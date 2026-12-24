/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The speed gate's workloads (`bench-gate.mjs`): what each primitive costs an
 * operation, measured on the tree at `root` - this one, or the reference the
 * gate holds it to. Each workload is its own number, warmed up and timed
 * `RUNS` times in this process, the median printed: the gate weighs each
 * against the same workload of the reference, none against a sum.
 *
 *   node scripts/bench-workloads.mjs <root> [--list | --short] [workload, ...]
 *
 * Prints one JSON object: ns an operation by workload. `--list`: their names alone. `--short`:
 * a few operations of each, which times nothing and shows that each still runs on that tree.
 */

import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A path made a file URL: a URL's pathname is no path on Windows (`/C:/...`).
const root = pathToFileURL(`${process.argv[2]
    ?? fileURLToPath(new URL('..', import.meta.url))}/`).href;
const short = process.argv.includes('--short');
const only = new Set(process.argv.slice(3).filter(one=>!one.startsWith('--')));
const lib = await import(`${root}src/index.js`);
// The stamps' table over a range, where the tree has one (a reference may not).
const stampsTables = await import(`${root}src/stamps.js`).catch(()=>null);
const RUNS = short ? 1 : 5;
const SHORT = 8;
// Sizes by an options object from 2.0.0; a reference tree before it takes numbers.
const objectSizes = typeof lib.createSpansMemory === 'function';
/** @param {number} count */
const identitiesBytes = count=>(objectSizes ? lib.identitiesBytes({ count })
    : lib.identitiesBytes(count));
/** @param {number} slots */
const quietBytes = slots=>(objectSizes ? lib.quietBytes({ slots }) : lib.quietBytes(slots));
/** @param {number} count */
const pagesAccountBytes = count=>(objectSizes ? lib.pagesAccountBytes({ count })
    : lib.pagesAccountBytes(count));
/** A method of three numbers answering a number, as both sides of a link declare it. */
const SUM_METHODS = { k: { add: { args: ['f64', 'f64', 'f64'], answer: 'f64' } } };

/**
 * The median ns an operation of `step` over `count` operations, after a
 * warm-up of as many.
 *
 * @param {number} asked  `count` @param {(i: number) => void} step
 */
const timed = (asked, step)=>{
    const count = short ? Math.min(asked, SHORT) : asked;
    for (let i = 0; i < count; i++)
    {
        step(i);
    }
    const runs = [];
    for (let run = 0; run < RUNS; run++)
    {
        const started = performance.now();
        for (let i = 0; i < count; i++)
        {
            step(i);
        }
        runs.push((performance.now() - started) * 1e6 / count);
    }
    return runs.sort((a, b)=>a - b)[RUNS >>> 1];
};

/**
 * Write stamps over a 4 GiB space, the tree's table (`openStampsTable`) or, where it has
 * none (the reference), what a host kept instead: a map of arrays by MiB, a stamp a page
 * and a block from a counter added to at each mark, and each watcher's array of the
 * stamps it last saw.
 *
 * @returns {Promise<{ mark: (address: number, length: number) => void,
 *     watch: (from: number, length: number) => { take: (into: Uint32Array) => number } }>}
 */
const stampsOver = async()=>{
    const pages = 2 ** 20;
    if (typeof stampsTables?.openStampsTable === 'function')
    {
        const { createStampsTable, openStampsTable, stampsTableBytes } = stampsTables;
        const memory = new SharedArrayBuffer(stampsTableBytes({ pages }));
        return openStampsTable(createStampsTable({ pages, memory, at: 0 }));
    }
    /** @type {Map<number, Uint32Array>} */
    const byMib = new Map();
    let clock = 0;
    /** @param {number} page */
    const arrayOf = page=>{
        let array = byMib.get(page >>> 8);
        if (array === undefined)
        {
            array = new Uint32Array(272);
            byMib.set(page >>> 8, array);
        }
        return array;
    };
    return {
        mark(address, length){
            const stamp = ++clock;
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                const array = arrayOf(page);
                array[page & 255] = stamp;
                array[256 + ((page >>> 4) & 15)] = stamp;
            }
        },
        watch(from, length){
            const first = from >>> 12;
            const count = length >>> 12;
            const seen = new Uint32Array(count);
            const blocks = new Uint32Array(count >>> 4);
            return { take(into){
                let n = 0;
                for (let block = 0; block < count >>> 4; block++)
                {
                    const array = byMib.get((first + block * 16) >>> 8);
                    const stamp = array === undefined ? 0
                        : array[256 + (((first >>> 4) + block) & 15)];
                    if (stamp === blocks[block])
                    {
                        continue;
                    }
                    blocks[block] = stamp;
                    for (let k = block * 16; k < block * 16 + 16; k++)
                    {
                        const now = /** @type {Uint32Array} */ (array)[(first + k) & 255];
                        if (now !== seen[k])
                        {
                            seen[k] = now;
                            into[n++] = first + k;
                        }
                    }
                }
                return n;
            } };
        },
    };
};

/** @param {any} keeper */
const directCalls = keeper=>({
    reserve: keeper.reserve,
    raise: (/** @type {string} */ name)=>keeper.raise(name),
    raiseLater: (/** @type {string} */ name)=>{
        keeper.raise(name);
    },
    drop: (/** @type {string} */ name)=>{
        keeper.drop(name);
    },
});

/** A keeper and its reader in this thread. @param {number} budget @param {number} segmentBytes */
const cacheOf = async(budget, segmentBytes)=>{
    /** @type {any} */
    let reader = null;
    // A reference from before 1.2 hands its segments over apart from the
    // memory (`segmentBuffers`, `announce`); the tree now has neither.
    const keeper = await lib.openKeeper({ budget, segmentBytes, disk: null,
        announce: (/** @type {any} */ message)=>reader?.adopt(message) });
    reader = lib.createReader({ shared: keeper.shared, segments: keeper.segmentBuffers?.(),
        keeper: directCalls(keeper) });
    return { keeper, reader };
};

/** What drops an answer nobody reads. */
const drop = ()=>{};
/**
 * How `link` tells a call: `tell` where the tree has it; where it has not (a reference before
 * 1.5), what a host did instead - a call whose answer nobody reads, its answer taken at
 * once so the calls waiting stay under the side's bound.
 *
 * @param {any} link
 * @returns {(target: string, method: string, args: any[]) => void}
 */
const toldBy = link=>(typeof link.tell === 'function' ? (target, method, args)=>link.tell(
    target, method, args) : (target, method, args)=>{
    link.call(target, method, args).catch(drop);
    link.pump();
});

/** A worker over `root`'s library, running `body` with `lib` and `workerData`. @param {string} body @param {any} data */
const workerOf = (body, data)=>new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.root + 'src/index.js').then(lib=>{ ${body} });`,
{ eval: true, workerData: { root, ...data } });

/**
 * The median ns of a blocking ask of three numbers whose other side, in its worker, answers
 * their sum: a method of a fixed schema where the tree declares one (`methods`) - in place
 * where slots of `words` words hold its arguments - a reference's value call where it does not.
 *
 * @param {number} words
 */
const askSum = async words=>{
    const { a, b } = lib.createLinkMemory({ capacity: 1 << 16, words });
    const server = workerOf(`
        const link = lib.openLink(workerData.end, { k: { add: (x, y, z)=>x + y + z } },
            { methods: workerData.methods });
        parentPort.postMessage('ready');
        link.serve();`, { end: a, methods: SUM_METHODS });
    await new Promise(resolve=>server.once('message', resolve));
    const link = lib.openLink(b, {}, { methods: SUM_METHODS });
    let sum = 0;
    const ns = timed(50_000, i=>{
        sum += link.ask('k', 'add', [i, 2, 3]);
    });
    await server.terminate();
    return sum < 0 ? NaN : ns;
};

/**
 * What a ring's two sides cost across two threads, each side a worker of its own: the
 * writer runs `writer` (its body, over `ring`, `back` - a ring the reader answers on -
 * and `data`), the reader drains `ring` as a reader's loop does, waiting on the doorbell
 * once it finds nothing, and answers one record on `back` for each record whose first
 * byte is 1. The worker that times says the ns of each of its rounds; the median is the
 * workload's. Single-thread numbers show neither the cache lines the two sides pass to
 * each other nor what the doorbell costs: these do.
 *
 * @param {string} writer @param {string} timer  which worker says the rounds: the writer's
 *     body posts them itself where it is `writer`; the reader posts one round each
 *     `data.round` records where it is `reader` @param {Record<string, number>} data
 * @returns {Promise<number>}
 */
const acrossThreads = async(writer, timer, data)=>{
    const memory = lib.createRingMemory({ capacity: 1 << 16 });
    const back = lib.createRingMemory({ capacity: 1 << 12 });
    const reader = workerOf(`
        const ring = lib.openRing(workerData.memory);
        const back = lib.openRing(workerData.back);
        const answer = new Uint8Array(8);
        const { round } = workerData;
        const total = workerData.total ?? workerData.burst * workerData.bursts;
        const times = [];
        let n = 0;
        let sum = 0;
        let started = 0;
        const take = (bytes, at, length)=>{
            if (bytes[at] === 1)
            {
                back.writeWaiting(answer);
            }
            sum += length;
        };
        parentPort.postMessage('ready');
        while (n < total)
        {
            const seen = ring.bell.seen();
            const count = ring.drainAt(take, 1024);
            if (count === 0)
            {
                // A stream's reader looks again at once: what is measured is the ring's
                // protocol between two busy cores, not how long a sleep takes to end.
                if (!workerData.busy)
                {
                    ring.bell.wait(seen);
                }
                continue;
            }
            if (n === 0)
            {
                started = performance.now();
            }
            n += count;
            while (workerData.timer === 'reader' && n >= (times.length + 1) * round)
            {
                const now = performance.now();
                times.push((now - started) * 1e6 / round);
                started = now;
            }
        }
        parentPort.postMessage(sum < 0 ? [] : times);`, { memory, back, ...data, timer });
    const writing = workerOf(`
        const ring = lib.openRing(workerData.memory);
        const back = lib.openRing(workerData.back);
        const times = [];
        let sum = 0;
        const answered = ()=>{
            for (;;)
            {
                const seen = back.bell.seen();
                if (back.drainAt(()=>{ sum++; }) > 0)
                {
                    return;
                }
                back.bell.wait(seen);
            }
        };
        parentPort.once('message', ()=>{
            ${writer}
            parentPort.postMessage(times);
        });`, { memory, back, ...data });
    await new Promise(resolve=>reader.once('message', resolve));
    const ended = new Promise(resolve=>(timer === 'reader' ? reader : writing).once('message',
        resolve));
    writing.postMessage('go');
    const times = /** @type {number[]} */ (await ended);
    await Promise.all([reader.terminate(), writing.terminate()]);
    // The first round warms the code up; the median of the others.
    const rest = times.slice(1).sort((a, b)=>a - b);
    return rest[rest.length >>> 1];
};

/** The writer's body of a stream: `total` records of `size` bytes written without a pause. */
const streamOf = `
    const record = new Uint8Array(workerData.size);
    for (let i = 0; i < workerData.total; i++)
    {
        while (!ring.write(record))
        {
            // Full: looked at again at once, as the reader does.
        }
    }`;

/**
 * The writer's body of round trips: `bursts` bursts of `burst` records of `size` bytes, the
 * last one asking for an answer, timed from the burst's first write to its answer; a pause
 * of `pauseMs` before each, slept, so that the reader has gone to sleep by then where it
 * is long.
 */
const burstsOf = `
    const record = new Uint8Array(workerData.size);
    const own = new Int32Array(new SharedArrayBuffer(4));
    let roundStart = performance.now();
    const rounds = [];
    for (let b = 0; b < workerData.bursts; b++)
    {
        if (workerData.pauseMs > 0)
        {
            Atomics.wait(own, 0, 0, workerData.pauseMs);
        }
        const started = performance.now();
        for (let k = 0; k < workerData.burst; k++)
        {
            record[0] = k === workerData.burst - 1 ? 1 : 0;
            ring.writeWaiting(record);
        }
        answered();
        rounds.push((performance.now() - started) * 1e6);
        if (rounds.length === workerData.round)
        {
            times.push(rounds.sort((x, y)=>x - y)[rounds.length >>> 1]);
            rounds.length = 0;
        }
    }`;

/**
 * A lending of `slots`, `stash` bytes and `data` bytes to lend from in one memory, its
 * two sides in this thread, each of an identity of its own.
 *
 * @param {number} stash @param {number} data @param {number} [slots]
 */
const lendingOf = (stash, data, slots = 1024)=>{
    const bytes = lib.lendingBytes({ slots, stash });
    const memory = new WebAssembly.Memory({ initial: Math.ceil((bytes + data) / 65536) + 1,
        maximum: Math.ceil((bytes + data) / 65536) + 1, shared: true });
    const lending = lib.createLendingMemory({ memory, at: 0, slots, stash });
    const table = lib.openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes(4)),
        at: 0, count: 4 });
    return { from: Math.ceil(bytes / 64) * 64, memory,
        lender: lib.openLender(lending, {}, { identity: table.join() }),
        borrower: lib.openBorrower(lending, {}, { identity: table.join() }) };
};

/**
 * A space of `frames` frames over `ram` pages in one memory, its page file nobody's: the
 * account, the identities, quiet, the table and the state in its first page, the null
 * frame in the second.
 *
 * @param {number} frames @param {number} ram @param {any} [pageFile]
 */
const spaceOf = (frames, ram, pageFile = null)=>{
    const F = lib.FRAME_BYTES;
    const account = ram + Math.ceil(frames / 4096);
    const idsAt = Math.ceil(pagesAccountBytes(account) / 64) * 64;
    const quietAt = idsAt + Math.ceil(identitiesBytes(4) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes(4) / 64) * 64;
    const stateAt = tableAt + frames * 4;
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 2 + account, shared: true });
    const identity = lib.openIdentities({ memory, at: idsAt, count: 4 }).join();
    const pages = lib.openPages({ memory, at: 0, first: 2, count: account, identity });
    const quiet = lib.openQuiet({ memory, at: quietAt, slots: 4, identity });
    const table = new Uint32Array(memory.buffer, tableAt, frames);
    for (let frame = 0; frame < frames; frame++)
    {
        lib.mapFrame(table, F, frame, -1);
    }
    return lib.openFrames({ memory, table, at: stateAt, nullFrame: F, pages, quiet,
        pageFile });
};

/**
 * A small range of a run placed and given, `held` bytes of 4 KiB ranges placed before it.
 *
 * @param {number} bytes @param {number} held
 */
const smallPlaced = async(bytes, held)=>{
    const run = await lib.createMemory({ memory: { hot: 64 << 20 }, threads: 4 });
    const before = Array.from({ length: held >>> 12 }, ()=>run.place(4 << 10));
    const ns = timed(100_000, ()=>run.give(run.place(bytes)));
    before.forEach(at=>run.give(at));
    run.close();
    return ns;
};

/**
 * How many lends `lender.outOver` answers over a range: its count, of the lends it put
 * in `into`; a tree whose `outOver` makes its answer (before 1.5.0) answers an array.
 *
 * @param {any} lender @param {number} address @param {number} length @param {number[]} into
 * @returns {number}
 */
const outOver = (lender, address, length, into)=>{
    const answer = lender.outOver(address, length, into);
    return typeof answer === 'number' ? answer : answer.length;
};


/**
 * The three-state lock of a word as a host wrote one by hand before Cellar had
 * one (`words.lock`): what the reference arm of the lock's workloads takes and
 * gives, the same algorithm, a compare-exchange from free, `xchg 2` and a wait
 * where held, `xchg 0` and a notify where it was 2.
 */
const HAND_LOCK = `({
    take(words, i){
        if (Atomics.compareExchange(words, i, 0, 1) !== 0)
        {
            while (Atomics.exchange(words, i, 2) !== 0)
            {
                Atomics.wait(words, i, 2);
            }
        }
    },
    release(words, i){
        if (Atomics.exchange(words, i, 0) === 2)
        {
            Atomics.notify(words, i, 1);
        }
    },
})`;
// The same source in this thread as in the workers given it.
const handLock = (0, eval)(HAND_LOCK);

/**
 * A lock of one word in shared memory taken and given on this thread: the
 * words' lock where the tree has one, else the hand-written one over the same
 * word. `counter` is incremented inside it.
 *
 * @param {SharedArrayBuffer} buffer
 */
const lockOver = buffer=>{
    const view = new Int32Array(buffer);
    if (typeof lib.openWords === 'function')
    {
        const lock = lib.openWords({ memory: buffer, at: 0, count: 2 }).lock(0);
        return ()=>{
            lock.take();
            view[1]++;
            lock.release();
        };
    }
    return ()=>{
        handLock.take(view, 0);
        view[1]++;
        handLock.release(view, 0);
    };
};

/**
 * The body of a worker that takes and gives the same lock as `lockOver` until
 * word 3 is set, as a thread contending with this one.
 */
const LOCK_TAKER = `
    const view = new Int32Array(workerData.buffer);
    const hand = ${HAND_LOCK};
    const lock = typeof lib.openWords === 'function'
        ? lib.openWords({ memory: workerData.buffer, at: 0, count: 2 }).lock(0) : null;
    parentPort.postMessage('ready');
    while (Atomics.load(view, 3) === 0)
    {
        lock ? lock.take() : hand.take(view, 0);
        view[1]++;
        lock ? lock.release() : hand.release(view, 0);
    }
    parentPort.postMessage('done');`;

/**
 * The body of a worker that writes 32-byte records into a ring several threads
 * share until word 0 of `stop` is set: a ring of many writers where the tree has
 * one, else a ring of one writer each write of which takes a lock of the
 * ring's (word 1 of `stop`), as a host shared one before.
 */
const RING_WRITER = `
    const stop = new Int32Array(workerData.stop);
    const hand = ${HAND_LOCK};
    const record = new Uint8Array(32);
    const many = typeof lib.openWritersRing === 'function';
    const ring = many ? lib.openWritersRing(workerData.ring) : lib.openRing(workerData.ring);
    parentPort.postMessage('ready');
    while (Atomics.load(stop, 0) === 0)
    {
        if (many)
        {
            ring.writeWaiting(record, 10);
            continue;
        }
        hand.take(stop, 1);
        const written = ring.write(record);
        hand.release(stop, 1);
        if (!written)
        {
            Atomics.wait(stop, 0, 0, 0.01);
        }
    }
    parentPort.postMessage('done');`;

/**
 * A token passed round `threads` workers, each waiting on a doorbell of its own and ringing
 * the next one's: the median ns a hand-off over rounds of `round` hand-offs, the first a
 * warm-up. Each wait looks as its doorbell learnt to, or `spinMs` where it names one. Past
 * the cores most hand-offs wake a thread asleep, and a wait that looks holds a core the
 * thread it waits for wants.
 *
 * @param {number} threads @param {number} round @param {number} [spinMs]
 * @returns {Promise<number>}
 */
const handoffs = async(threads, round, spinMs)=>{
    const bells = Array.from({ length: threads }, ()=>lib.createDoorbell());
    const workers = bells.map((_, id)=>workerOf(`
        const { bells, id, round, spinMs } = workerData;
        const mine = lib.openDoorbell(bells[id]);
        const next = lib.openDoorbell(bells[(id + 1) % bells.length]);
        const times = [];
        parentPort.once('message', ()=>{
            if (id === 0)
            {
                next.ring();
            }
            let started = performance.now();
            for (let seen = 0, laps = 0; times.length < 6; )
            {
                mine.wait(seen, undefined, spinMs);
                seen = mine.seen();
                next.ring();
                if (id === 0 && ++laps * bells.length >= round)
                {
                    const now = performance.now();
                    times.push((now - started) * 1e6 / (laps * bells.length));
                    started = now;
                    laps = 0;
                }
            }
            parentPort.postMessage(times);
        });
        parentPort.postMessage('ready');`, { bells, id, round, spinMs }));
    await Promise.all(workers.map(worker=>new Promise(resolve=>worker.once('message', resolve))));
    const ended = new Promise(resolve=>workers[0].once('message', resolve));
    for (const worker of workers)
    {
        worker.postMessage('go');
    }
    const times = /** @type {number[]} */ (await ended);
    await Promise.all(workers.map(worker=>worker.terminate()));
    const rest = times.slice(1).sort((a, b)=>a - b);
    return rest[rest.length >>> 1];
};

/** @type {Record<string, () => Promise<number> | number>} */
/**
 * What a host did to read a range over lends told ahead where the tree had no
 * borrower's index (before 1.5.0): its own lists of the lends told and begun, walked for
 * each page of 4 KiB the read touches, a page a lend covers in part read byte by byte,
 * the newest lend over each deciding; then every lend begun done.
 *
 * @param {any} borrower @param {WebAssembly.Memory} memory @param {Uint8Array} target
 */
const hostListsOf = (borrower, memory, target)=>{
    /** The lends told and not begun: lend, address, length. */
    /** @type {number[]} */
    const waiting = [];
    /** @type {{ address: number, bytes: Uint8Array }[]} */
    let lent = [];
    /** @type {number[]} */
    const begun = [];
    /** @param {number} address @param {number} length */
    const beginOver = (address, length)=>{
        for (let k = 0; k < waiting.length;)
        {
            const start = waiting[k + 1];
            if (address < start + waiting[k + 2] && address + length > start)
            {
                const where = borrower.begin(waiting[k]);
                lent.push({ address: start, bytes: new Uint8Array(memory.buffer,
                    where >= 0 ? where : start, waiting[k + 2]) });
                begun.push(waiting[k]);
                waiting.splice(k, 3);
                continue;
            }
            k += 3;
        }
    };
    /** @param {number} address @param {number} length @returns {Uint8Array | null} */
    const inPlace = (address, length)=>{
        if (waiting.length > 0)
        {
            beginOver(address, length);
        }
        for (let k = lent.length - 1; k >= 0; k--)
        {
            const one = lent[k];
            if (address < one.address + one.bytes.length && address + length > one.address)
            {
                return address >= one.address && address + length <= one.address
                    + one.bytes.length ? one.bytes.subarray(address - one.address,
                        address - one.address + length) : null;
            }
        }
        return new Uint8Array(memory.buffer, address, length);
    };
    return {
        /** @param {number} lend @param {number} address @param {number} length */
        tell(lend, address, length){
            waiting.push(lend, address, length);
        },
        /** @param {number} address @param {number} length */
        read(address, length){
            for (let copied = 0; copied < length;)
            {
                const page = address + copied;
                const take = Math.min(4096 - page % 4096, length - copied);
                const bytes = inPlace(page, take);
                if (bytes !== null)
                {
                    target.set(bytes, copied);
                }
                else
                {
                    for (let k = 0; k < take; k++)
                    {
                        target[copied + k] = /** @type {Uint8Array} */ (inPlace(page + k, 1))[0];
                    }
                }
                copied += take;
            }
            for (const lend of begun)
            {
                borrower.done(lend);
            }
            begun.length = 0;
            lent = [];
        },
    };
};

/**
 * The median ns a span of `bytes` is placed and another given back, 256 held: a slot of a
 * grain at 240 bytes or fewer, a block of grains above.
 *
 * @param {number} bytes
 */
const spansChurn = (bytes, held = 256)=>{
    const identities = lib.openIdentities({ memory: new SharedArrayBuffer(identitiesBytes(8)),
        at: 0, count: 8 });
    // A tree before 2.0.0's names named its spans' memory createSpans; one before 2.0.0
    // has none: not measured there (null).
    const create = lib.createSpansMemory ?? lib.createSpans;
    if (typeof create !== 'function')
    {
        return null;
    }
    const spans = lib.openSpans(create({ bytes: 4 << 20 }), { identity: identities.join() });
    if (held === 0)
    {
        return timed(200_000, ()=>spans.give(spans.place(bytes)));
    }
    const values = Array.from({ length: held }, ()=>spans.place(bytes));
    return timed(200_000, i=>{
        spans.give(values[i % held]);
        values[i % held] = spans.place(bytes);
    });
};

const workloads = {
    // A registry's values: many small ones placed and given by one thread.
    'spans place and give 20 B': async()=>spansChurn(20),
    'spans place and give 200 B': async()=>spansChurn(200),
    'spans place and give 1 KiB': async()=>spansChurn(1024),
    // One value placed and given with nothing else held: its slab made and given each time.
    'spans place and give 20 B, alone': async()=>spansChurn(20, 0),
    // A body put under names never written, into a cache with room.
    'cache put new 256 B': async()=>{
        const { keeper, reader } = await cacheOf(256 << 20, 1 << 20);
        const body = new Uint8Array(256);
        let n = 0;
        const ns = timed(20000, ()=>reader.put(`new/${n++}`, body));
        keeper.close();
        return ns;
    },
    // The same names written again and again: the body replaced.
    'cache put over 256 B': async()=>{
        const { keeper, reader } = await cacheOf(64 << 20, 1 << 20);
        const body = new Uint8Array(256);
        const ns = timed(50000, i=>reader.put(`over/${i & 1023}`, body));
        keeper.close();
        return ns;
    },
    // As the same, each the only copy of what it holds: a program's written file, a texture.
    'cache put over 256 B, only copies': async()=>{
        const { keeper, reader } = await cacheOf(64 << 20, 1 << 20);
        const body = new Uint8Array(256);
        const flags = lib.reserveFlags({ onlyCopy: true, disk: 'run' });
        const ns = timed(50000, i=>reader.put(`over/${i & 1023}`, body, flags));
        keeper.close();
        return ns;
    },
    'cache put over 64 KiB': async()=>{
        const { keeper, reader } = await cacheOf(256 << 20, 1 << 20);
        const body = new Uint8Array(65536);
        const ns = timed(5000, i=>reader.put(`over/${i & 255}`, body));
        keeper.close();
        return ns;
    },
    // More names than the budget holds: every put makes a body leave.
    'cache put full 4 KiB': async()=>{
        const { keeper, reader } = await cacheOf(4 << 20, 1 << 20);
        const body = new Uint8Array(4096);
        const ns = timed(20000, i=>reader.put(`full/${i & 4095}`, body));
        keeper.close();
        return ns;
    },
    // As a game's cache held to a budget in a load: a run's memory, a body gone for each put, and
    // the pages past a body given back, so its segments are many and few pages lie in a row.
    'cache put past its budget 300 KB, a run\'s memory': async()=>{
        const MIB = 1 << 20;
        const run = await lib.createMemory({ memory: { hot: 180 * MIB, limit: 360 * MIB },
            threads: 4 });
        const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, budget: 128 * MIB,
            disk: null });
        // A reference from before the keeper handed out its calls is given them one by one.
        const reader = run.reader({ ...keeper.calls ?? directCalls(keeper) });
        const body = new Uint8Array(300_000);
        let n = 0;
        const put = ()=>reader.put(`past/${n++}`, body);
        for (let filled = 0; filled < 800; filled++)
        {
            put();
        }
        const ns = timed(200, put);
        run.close();
        return ns;
    },
    // A reservation written in place, committed and read back.
    'cache reserve 256 B': async()=>{
        const { keeper, reader } = await cacheOf(64 << 20, 1 << 20);
        const first = (/** @type {Uint8Array} */ body)=>body[0];
        const ns = timed(50000, i=>{
            const name = `reserve/${i & 1023}`;
            const into = reader.reserve(name, 256);
            into[0] = i;
            reader.commit(name);
            reader.with(name, first);
        });
        keeper.close();
        return ns;
    },
    'cache hit 256 B': async()=>{
        const { keeper, reader } = await cacheOf(64 << 20, 1 << 20);
        const body = new Uint8Array(256);
        for (let i = 0; i < 1024; i++)
        {
            reader.put(`hit/${i}`, body);
        }
        const names = Array.from({ length: 1024 }, (_, i)=>`hit/${i}`);
        const first = (/** @type {Uint8Array} */ b)=>b[0];
        const ns = timed(1_000_000, i=>reader.with(names[i & 1023], first));
        keeper.close();
        return ns;
    },
    'cache hit 64 KiB': async()=>{
        const { keeper, reader } = await cacheOf(256 << 20, 1 << 20);
        const body = new Uint8Array(65536);
        for (let i = 0; i < 256; i++)
        {
            reader.put(`hit/${i}`, body);
        }
        const names = Array.from({ length: 256 }, (_, i)=>`hit/${i}`);
        const first = (/** @type {Uint8Array} */ b)=>b[0];
        const ns = timed(1_000_000, i=>reader.with(names[i & 255], first));
        keeper.close();
        return ns;
    },
    // A wait for a record committed already, as a reader that keeps up asks for each:
    // `waitFor` where the tree has it, a reference's read where it has not.
    'journal waitFor a record committed': ()=>{
        const journal = lib.openJournal(lib.createJournalMemory({ records: 4096, bytes: 1 << 20 }));
        for (let i = 0; i < 4096; i++)
        {
            journal.draft(16).setFloat64(8, i, true);
            journal.commit();
        }
        const end = journal.written();
        const waits = typeof journal.waitFor === 'function';
        const take = (/** @type {DataView} */ view)=>view.getFloat64(8, true);
        let arrived = 0;
        const ns = timed(1_000_000, i=>{
            const sequence = (end - 1 - (i & 1023)) >>> 0;
            arrived += (waits ? journal.waitFor(sequence, 0)
                : journal.read(sequence, take) !== undefined) ? 1 : 0;
        });
        return arrived === 0 ? NaN : ns;
    },
    // With no wait for a record counted, as here: the writer reads the count of
    // waits by the load its bracket makes anyway, so a commit costs what it did
    // before a journal could be waited on. The case a commit is judged by.
    'journal commit 16 B': ()=>{
        const journal = lib.openJournal(lib.createJournalMemory({ records: 4096, bytes: 1 << 20 }));
        return timed(1_000_000, i=>{
            const draft = journal.draft(16);
            draft.setUint32(0, i, true);
            draft.setFloat64(8, i, true);
            journal.commit();
        });
    },
    'journal read 16 B': ()=>{
        const journal = lib.openJournal(lib.createJournalMemory({ records: 4096, bytes: 1 << 20 }));
        for (let i = 0; i < 4096; i++)
        {
            journal.draft(16).setFloat64(8, i, true);
            journal.commit();
        }
        const end = journal.written();
        const take = (/** @type {DataView} */ view)=>view.getFloat64(8, true);
        let sum = 0;
        const ns = timed(1_000_000, i=>{
            sum += journal.read((end - 1 - (i & 1023)) >>> 0, take) ?? 0;
        });
        return sum < 0 ? NaN : ns;
    },
    // A record written and drained in one thread: the ring's own work, no wait.
    'ring write and drain 64 B': ()=>{
        const ring = lib.openRing(lib.createRingMemory({ capacity: 1 << 16 }));
        const record = new Uint8Array(64);
        let sum = 0;
        const take = (/** @type {Uint8Array} */ bytes)=>{
            sum += bytes[0];
        };
        const ns = timed(1_000_000, i=>{
            record[0] = i;
            ring.write(record);
            ring.drain(take);
        });
        return sum < 0 ? NaN : ns;
    },
    // A record of 256 KiB, 8-byte fields encoded one by one, through a ring of 64 KiB and read
    // part by part in this thread: built straight in the ring in parts where the tree can
    // (`ring.record`); where it cannot (the reference), what a host did instead - the record
    // built in a buffer of its own, then copied into the ring in parts, each a record.
    'ring record 256 KiB in parts': ()=>{
        const ring = lib.openRing(lib.createRingMemory({ capacity: 1 << 16 }));
        const words = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.byteLength);
        const FIELDS = 32768;
        const own = new DataView(new ArrayBuffer(FIELDS * 8));
        const record = new Uint8Array(own.buffer);
        let sum = 0;
        const part = (/** @type {Uint8Array} */ bytes, /** @type {number} */ at)=>{
            sum += bytes[at];
        };
        const whole = (/** @type {Uint8Array} */ bytes)=>{
            sum += bytes[0];
        };
        const out = ring.record;
        const ns = timed(200, i=>{
            if (out)
            {
                // Room asked for once, as much as the part has; the fields written in it.
                for (let k = 0; k < FIELDS;)
                {
                    let at = out.reserve(8, (FIELDS - k) * 8);
                    while (at < 0)
                    {
                        ring.drainParts(part);
                        at = out.reserve(8, (FIELDS - k) * 8);
                    }
                    const end = k + (out.granted() >>> 3);
                    for (const first = k; k < end; k++)
                    {
                        words.setFloat64(at + (k - first) * 8, i + k, true);
                    }
                    out.wrote((out.granted() >>> 3) * 8);
                }
                out.end();
                ring.drainParts(part);
                return;
            }
            for (let k = 0; k < FIELDS; k++)
            {
                own.setFloat64(k * 8, i + k, true);
            }
            for (let sent = 0; sent < record.length;)
            {
                const length = Math.min(ring.maxRecord, record.length - sent);
                const at = ring.reserve(length);
                if (at < 0)
                {
                    ring.drain(whole);
                    continue;
                }
                ring.bytes.set(record.subarray(sent, sent + length), at);
                ring.commit();
                sent += length;
            }
            ring.drain(whole);
        });
        return sum < 0 ? NaN : ns;
    },
    // Small records streamed from a writer worker to a reader worker, both busy - each
    // looks again at once where the ring is full or empty, neither sleeps: ns a record,
    // the reader's count (six rounds of 400,000; the first a warm-up).
    'ring stream 16 B across threads': ()=>acrossThreads(streamOf, 'reader',
        { size: 16, total: 2_400_000, round: 400_000, busy: 1 }),
    'ring stream 64 B across threads': ()=>acrossThreads(streamOf, 'reader',
        { size: 64, total: 2_400_000, round: 400_000, busy: 1 }),
    // A burst of 32 records of 32 bytes and the reader's answer to its last: ns a round
    // trip, the reader awake (it looks for the next burst as it comes).
    'ring burst 32 x 32 B round trip': ()=>acrossThreads(burstsOf, 'writer',
        { size: 32, burst: 32, bursts: 24_000, round: 4000, pauseMs: 0 }),
    // One record to a reader asleep on its doorbell (2 ms after the last), and its answer:
    // the wake's ns.
    'ring wake asleep round trip': ()=>acrossThreads(burstsOf, 'writer',
        { size: 16, burst: 1, bursts: 600, round: 100, pauseMs: 2 }),
    // A token passed back and forth between two threads, each waiting on its doorbell as it
    // learnt to: ns a hand-off, the other side mostly caught by the look before a sleep.
    'bell hand-off 2 threads': ()=>handoffs(2, 50_000),
    // The same round twice as many threads as the machine has cores: ns a hand-off, most a
    // sleeping thread's wake, the waits that look holding cores the others want.
    'bell hand-off 2 x cores threads': ()=>handoffs(2 * availableParallelism(), 4000),
    // The same with each wait naming a spin of its own of 0.05 ms, as a host whose waits look
    // longer while it has cores to spare names one.
    'bell hand-off 2 x cores threads, spin named': ()=>handoffs(2 * availableParallelism(),
        4000, 0.05),
    'table add counting': ()=>{
        const table = lib.openTable(lib.createTableMemory({ rows: 8, columns: ['bytes', 'writes'],
            counting: ['bytes', 'writes'] }));
        return timed(5_000_000, i=>{
            table.add(i & 7, 0, 4);
            table.add(i & 7, 1, 1);
        });
    },
    'table add wide': ()=>{
        const table = lib.openTable(lib.createTableMemory({ rows: 8, columns: ['level'] }));
        return timed(1_000_000, i=>table.add(i & 7, 0, (i & 1) === 0 ? 3 : -3));
    },
    // A run's places: a small range (a span of the head's segment) and a run of whole
    // pages, each placed and given back, and a reach of a page reached already - the
    // record a give and a reach find their run by.
    'memory place and give 256 B': async()=>{
        const run = await lib.createMemory({ memory: { hot: 64 << 20 }, threads: 4 });
        const ns = timed(200_000, ()=>run.give(run.place(256)));
        run.close();
        return ns;
    },
    'memory place and give 32 KiB': async()=>smallPlaced(32 << 10, 0),
    // With the segment small ranges are placed in first full: past it.
    'memory place and give 256 B, the first segment full': async()=>smallPlaced(256, 4 << 20),
    'memory place and give 4 KiB, the first segment full': async()=>smallPlaced(4 << 10, 4 << 20),
    'memory place and give 32 KiB, the first segment full': async()=>smallPlaced(32 << 10,
        4 << 20),
    'memory place and give 1 MiB': async()=>{
        const run = await lib.createMemory({ memory: { hot: 64 << 20 }, threads: 4 });
        // Runs held beside it, so a give finds its record among others.
        const held = Array.from({ length: 32 }, ()=>run.place(1 << 20));
        const ns = timed(20_000, ()=>run.give(run.place(1 << 20)));
        held.forEach(at=>run.give(at));
        run.close();
        return ns;
    },
    'memory reach a page reached': async()=>{
        const run = await lib.createMemory({ memory: { hot: 64 << 20, reserve: 64 << 20 },
            threads: 4 });
        const at = run.place(16 << 20, { reaching: true });
        run.reach(at, 0, 1);
        const ns = timed(500_000, ()=>run.reach(at, 0, 1));
        run.give(at);
        run.close();
        return ns;
    },
    // A page taken and given back where nobody waits for one: the path a wait for room
    // (`withRoom`) must not slow.
    'pages take and give': async()=>{
        const run = await lib.createMemory({ memory: { hot: 64 << 20 }, threads: 4 });
        const ns = timed(100_000, ()=>run.pages.give(run.pages.take().page));
        run.close();
        return ns;
    },
    // Each page of a range reserved past the RAM reached once, charged as it is: ns a page,
    // the range given back and placed again between runs, out of the time (a give of a
    // range reached costs pages' worth of its own).
    'memory reach a page new': async()=>{
        const run = await lib.createMemory({ memory: { hot: 128 << 20, reserve: 64 << 20 },
            threads: 4 });
        const pages = 1000;
        let at = run.place(pages * lib.PAGE_BYTES, { reaching: true });
        const runs = [];
        for (let round = 0; round < 160; round++)
        {
            const started = performance.now();
            for (let page = 0; page < pages; page++)
            {
                run.reach(at, page * lib.PAGE_BYTES, page * lib.PAGE_BYTES + 1);
            }
            runs.push((performance.now() - started) * 1e6 / pages);
            run.give(at);
            at = run.place(pages * lib.PAGE_BYTES, { reaching: true });
        }
        run.give(at);
        run.close();
        // The first 60 rounds warm up, as `timed`'s first pass does; the median of the
        // rest: a round of 1000 reaches lasts a third of a millisecond, and one round moves.
        return runs.slice(60).sort((a, b)=>a - b)[50];
    },
    'account take and give': ()=>{
        const account = lib.openAccount(lib.createAccountMemory({ limit: 1 << 30,
            kinds: { guest: 1 << 30 } }));
        return timed(1_000_000, ()=>{
            account.take(4096, 'guest');
            account.give(4096, 'guest');
        });
    },
    // A host's write made its program's own where there is nothing to do, as nearly every
    // write is: a frame no source backs, beside an image of 32 frames still clean (2 MiB).
    // `own` where the tree has it - no lock taken where nothing is to change; where it has
    // not (the reference), what a host did instead: a walk of each sourced range's set of
    // clean frames for those the write reaches.
    // A map of 16 frames mapped already, as a host maps a range it may have mapped: each
    // frame looked at, none given a page.
    'frames map 16 frames mapped': ()=>{
        const F = lib.FRAME_BYTES;
        const space = spaceOf(64, 64);
        space.map(0, 16 * F);
        let answers = 0;
        const ns = timed(500_000, ()=>{
            answers += space.map(0, 16 * F) === 'ok' ? 1 : 0;
        });
        return answers === 0 ? NaN : ns;
    },
    // A frame in its page faulted, as one a thread met just after another brought it back.
    'frames fault, in its page': ()=>{
        const F = lib.FRAME_BYTES;
        const space = spaceOf(64, 64);
        space.map(0, 16 * F);
        return timed(500_000, i=>space.fault(i & 15));
    },
    // A frame put out and faulted back, its 64 KiB copied out and in by a page file in memory.
    'frames put out and fault back': ()=>{
        const F = lib.FRAME_BYTES;
        const kept = new Map();
        const free = Array.from({ length: 8 }, ()=>new Uint8Array(F));
        const space = spaceOf(64, 64, {
            evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                const page = kept.get(name) ?? free.pop() ?? new Uint8Array(F);
                page.set(view);
                kept.set(name, page);
                return true;
            },
            restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                view.set(kept.get(name));
                return true;
            },
            drop: (/** @type {string} */ name)=>{
                const page = kept.get(name);
                page !== undefined && free.push(page);
                return kept.delete(name);
            },
        });
        space.map(0, 16 * F);
        let back = 0;
        const ns = timed(4000, i=>{
            const frame = i & 15;
            back += space.evictNow(frame * F, F) === 1 && space.fault(frame) === 'ok' ? 1 : 0;
        });
        return back === 0 ? NaN : ns;
    },
    'frames own nothing to do': ()=>{
        const F = lib.FRAME_BYTES;
        const space = spaceOf(64, 64);
        space.source(0, 32 * F, { fill: ()=>true, writable: ()=>false });
        space.map(32 * F, 32 * F);
        const sourced = new Map([[0, { end: 32, clean: new Set(Array.from({ length: 32 },
            (_, k)=>k)) }]]);
        const owns = typeof space.own === 'function';
        let owned = 0;
        const ns = timed(1_000_000, i=>{
            const from = (32 + ((i * 7) & 31)) * F + (i & 4095);
            if (owns)
            {
                owned += space.own(from, 16);
                return;
            }
            const first = Math.floor(from / F);
            const end = Math.ceil((from + 16) / F);
            for (const range of sourced.values())
            {
                for (const frame of range.clean)
                {
                    if (frame >= first && frame < end)
                    {
                        owned++;
                    }
                }
            }
        });
        return owned === 0 ? ns : NaN;
    },
    // A blocking ask of a server in a worker, answered from its slot.
    'channel ask round trip': async()=>{
        const memory = lib.createChannel({ slots: 4, slotBytes: 64 });
        const server = workerOf(`
            const server = lib.openServer(workerData.memory);
            const answer = new Uint8Array(1);
            for (;;) {
                try { server.serve(request=>{ answer[0] = request[0]; return answer; },
                    { timeoutMs: 1000 }); }
                catch (e) { if (e instanceof lib.ChannelClosed) break; throw e; }
            }`, { memory });
        const client = lib.openClient(memory);
        const request = new Uint8Array(1);
        const ns = timed(100_000, i=>{
            request[0] = i;
            client.ask(request);
        });
        client.close();
        await server.terminate();
        return ns;
    },
    // A 400 KB range lent, claimed before it is read (stashed) and copied out, in a stash
    // of 4 MiB whose free half lies in rooms of 32 KiB: one lend of pieces where the tree
    // has them; where it has not (the reference), what a host did instead - seven lends
    // of 64 KiB, each its own lend, claim and read.
    'lend 400 KB scattered': ()=>{
        const { from, lender, borrower } = lendingOf(1 << 22, 1 << 20);
        for (let k = 0; k < 128; k += 2)
        {
            lender.lend(from, 32768);
            borrower.borrow(lender.lend(from, 32768), ()=>{});
        }
        const length = 400_000;
        const target = new Uint8Array(length);
        const pieced = lib.IN_PIECES !== undefined;
        let to = 0;
        /** @param {Uint8Array} bytes @param {number} offset @param {number} piece @param {number} at */
        const copy = (bytes, offset, piece, at)=>{
            target.set(bytes.subarray(offset, offset + piece), to + at);
        };
        return timed(500, ()=>{
            if (pieced)
            {
                const lend = lender.lend(from, length, { pieces: true });
                lender.claim(from, length);
                borrower.copyInto(lend, target);
                return;
            }
            for (to = 0; to < length; to += 65536)
            {
                const piece = Math.min(65536, length - to);
                const lend = lender.lend(from + to, piece);
                lender.claim(from + to, piece);
                borrower.borrow(lend, copy);
            }
        });
    },
    // A range of 2 MiB read as a played call reads it, over 128 lends of 3000 bytes told
    // ahead (every other claimed, so stashed), each over the edge of a page of 4 KiB: by
    // the borrower's index by page where the tree has one; where it has not (the
    // reference), what a host did instead (`hostListsOf`).
    'lend read over 128 lends': ()=>{
        const span = 1 << 21;
        const { from, memory, lender, borrower } = lendingOf(1 << 20, span);
        const target = new Uint8Array(span);
        const indexed = typeof borrower.readInto === 'function';
        const host = hostListsOf(borrower, memory, target);
        const count = 128;
        const at = (/** @type {number} */ k)=>from + k * (span / count) + 4096 - 1500;
        // The reference's read takes far longer: fewer of it, to the same ns a read.
        return timed(indexed ? 200 : 4, ()=>{
            for (let k = 0; k < count; k++)
            {
                const lend = lender.lend(at(k), 3000);
                if (k % 2 === 1)
                {
                    lender.claim(at(k), 1);
                }
                if (indexed)
                {
                    borrower.expect(lend);
                }
                else
                {
                    host.tell(lend, at(k), 3000);
                }
            }
            if (indexed)
            {
                borrower.readInto(from, span, target);
                borrower.finish();
                return;
            }
            host.read(from, span);
        });
    },
    // A read over 1024 lends of one byte told ahead, a byte apart, every fourth claimed
    // (so stashed): a read as fragmented as lends get, each lend a run of its own, and
    // no lend over all of it. Where the tree has no `readInto` (the reference), what a
    // host did instead (`hostListsOf`).
    'lend read over 1024 lends apart': ()=>{
        const count = 1024;
        const span = 2 * count;
        const { from, memory, lender, borrower } = lendingOf(1 << 20, span, 2 * count);
        const target = new Uint8Array(span);
        const indexed = typeof borrower.readInto === 'function';
        const host = hostListsOf(borrower, memory, target);
        return timed(indexed ? 200 : 4, ()=>{
            for (let k = 0; k < count; k++)
            {
                const lend = lender.lend(from + 2 * k, 1);
                if (k % 4 === 1)
                {
                    lender.claim(from + 2 * k, 1);
                }
                if (indexed)
                {
                    borrower.expect(lend);
                }
                else
                {
                    host.tell(lend, from + 2 * k, 1);
                }
            }
            if (indexed)
            {
                borrower.readInto(from, span, target);
                borrower.finish();
                return;
            }
            host.read(from, span);
        });
    },
    // A host's read of one lend's 64 bytes and its finish, call after call: what each call
    // a played program makes on bytes lent costs past the copy. Where the tree has no
    // `readInto` (the reference), what a host did instead, as 'lend read over 128 lends'
    // has it: its own list of the lends told, those over the range begun and their bytes
    // copied from where each lies, then each done.
    'lend read 64 B, one lend': ()=>{
        const { from, memory, lender, borrower } = lendingOf(1 << 16, 1 << 16);
        const target = new Uint8Array(64);
        const indexed = typeof borrower.readInto === 'function';
        /** The reference's list of the lends told and not begun: lend, address, length. */
        /** @type {number[]} */
        const waiting = [];
        return timed(200_000, ()=>{
            const lend = lender.lend(from, 64);
            if (indexed)
            {
                borrower.expect(lend);
                borrower.readInto(from, 64, target);
                borrower.finish();
                return;
            }
            waiting.push(lend, from, 64);
            for (let k = 0; k < waiting.length; k += 3)
            {
                const start = waiting[k + 1];
                if (start < from + 64 && start + waiting[k + 2] > from)
                {
                    const where = borrower.begin(waiting[k]);
                    target.set(new Uint8Array(memory.buffer, where >= 0 ? where : start, 64));
                    borrower.done(waiting[k]);
                }
            }
            waiting.length = 0;
        });
    },
    // Where a pinned byte lies (`Frames.where`), read with the epoch its pin was taken
    // at and nothing detached: what a lend of a frame space pays for each run it reads.
    // Where the tree takes no epoch (the reference), the same read.
    'frames where, 0 moved': ()=>{
        const F = lib.FRAME_BYTES;
        const space = spaceOf(600, 300);
        space.map(0, 256 * F);
        space.pin(0, 256 * F);
        const epoch = typeof space.epoch === 'function' ? space.epoch() : 0;
        let sum = 0;
        const ns = timed(1_000_000, i=>{
            sum += space.where((i & 255) * F + 64, epoch);
        });
        return sum < 0 ? NaN : ns;
    },
    // A frame of 256 lends of 8 KiB, 2 MiB out at once past a stash of 1 MiB, one in 16
    // claimed before it is read (most never are), then every lend read: the tree lends
    // each, a claim taking a room for its copy; where a lend is refused (the reference,
    // whose lends took their room at the lend), what a host did instead - a copy of its
    // bytes at once, as a lend's refusal says. ns a frame.
    'lend past the stash': ()=>{
        const span = 1 << 21;
        const { from, memory, lender, borrower } = lendingOf(1 << 20, span);
        const count = 256;
        const length = 8192;
        const copy = new Uint8Array(length);
        const lends = new Float64Array(count);
        const none = ()=>{};
        return timed(200, ()=>{
            for (let k = 0; k < count; k++)
            {
                lends[k] = lender.lend(from + k * length, length);
                if (lends[k] < 0)
                {
                    copy.set(new Uint8Array(memory.buffer, from + k * length, length));
                }
            }
            for (let k = 0; k < count; k += 16)
            {
                lender.claim(from + k * length, length);
            }
            for (let k = 0; k < count; k++)
            {
                if (lends[k] >= 0)
                {
                    borrower.borrow(lends[k], none);
                }
            }
        });
    },
    // 256 lends of two pages of 4 KiB each over 2 MiB, all but 11 read and done in turn,
    // then a write to each of the 512 pages, the 11 lends never read stashed by the claims
    // of their pages: each write asks the lender which lends read its page in place where
    // the tree can (`outOver`), and claims only where one does; where it cannot (the
    // reference), what a host did instead - its own list of the lends' pages, those of the
    // oldest it let go of only from the first and only once read, and every write looking
    // through the whole list for the lends over its page.
    'lend write per page over 256 lends': ()=>{
        const span = 1 << 21;
        const { from, lender, borrower } = lendingOf(1 << 22, span);
        const asked = typeof lender.outOver === 'function';
        /** @type {number[]} */
        const into = [];
        const count = 256;
        /** @type {number[]} */
        const lends = [];
        /** The reference's list, oldest first from `head`: a lend and its first and last page. */
        /** @type {{ lend: number, first: number, last: number }[]} */
        let holds = [];
        let head = 0;
        const none = ()=>{};
        return timed(asked ? 200 : 20, ()=>{
            for (let k = 0; k < count; k++)
            {
                const at = from + k * 8192;
                lends[k] = lender.lend(at, 8192);
                if (!asked)
                {
                    holds.push({ lend: lends[k], first: at / 4096, last: at / 4096 + 1 });
                }
            }
            for (let k = 0; k < count; k++)
            {
                if (k % 23 !== 0)
                {
                    borrower.borrow(lends[k], none);
                }
            }
            for (let page = from; page < from + span; page += 4096)
            {
                if (asked)
                {
                    if (outOver(lender, page, 4096, into) > 0)
                    {
                        lender.claim(page, 4096);
                    }
                    continue;
                }
                while (head < holds.length && lender.settled(holds[head].lend))
                {
                    head++;
                }
                holds = holds.slice(head);
                head = 0;
                const number = page / 4096;
                const over = holds.filter(hold=>hold.first <= number && hold.last >= number);
                for (const hold of over)
                {
                    if (!lender.settled(hold.lend))
                    {
                        lender.claim(page, 4096);
                    }
                }
                holds = holds.filter(hold=>!over.includes(hold));
            }
            for (let k = 0; k < count; k += 23)
            {
                borrower.borrow(lends[k], none);
            }
        });
    },
    // A game's frame and the stores that trap on pages under its lends: 400 textures of
    // 4 KiB to 1 MiB lent once, 40 never read; then each frame 1000 draws, each lending
    // a slice of a dynamic vertex buffer and of an index buffer and a constant block at
    // one of 8 addresses, the borrower reading the frame before and 90% of this one (about
    // 3300 lends in the slots, 340 out); then 256 pages asked which lends read them in
    // place, of the two buffers, the constants and the textures. The tree asks `outOver`
    // (an index that kept a lend done until its slot went back met about 1130 lends at
    // the page of the constants, 100 of them out, where it meets about 120 once a walk
    // lets the lends done go); where it has none (the reference), what a host did
    // instead - its own list of the lends, those of the oldest let go of only from the
    // first and once read, each question looking through the whole list. ns a frame.
    'lend outOver per page, a game\'s frame': ()=>{
        const span = 512 << 20;
        const { from, lender, borrower } = lendingOf(1 << 24, span, 4096);
        const asked = typeof lender.outOver === 'function';
        /** @type {number[]} */
        const into = [];
        let seed = 1;
        const random = (/** @type {number} */ most)=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return (seed >>> 8) % most;
        };
        const none = ()=>{};
        /** A lend read, where it was made: a tree whose lends took a room refused some. @param {number} made */
        const read = made=>{
            if (made >= 0)
            {
                borrower.borrow(made, none);
            }
        };
        /** The reference's list, oldest first from `head`: a lend and where it lies. */
        /** @type {{ lend: number, from: number, to: number }[]} */
        let holds = [];
        let head = 0;
        /** @param {number} at @param {number} length */
        const lend = (at, length)=>{
            const made = lender.lend(at, length);
            if (!asked && made >= 0)
            {
                holds.push({ lend: made, from: at, to: at + length });
            }
            return made;
        };
        const textures = from + (32 << 20);
        for (let k = 0, at = textures; k < 400; k++)
        {
            const length = 1 << (12 + random(9));
            const made = lend(at, length);
            if (k % 10 !== 0)
            {
                read(made);
            }
            at += length;
        }
        const vb = from;
        const ib = from + (4 << 20);
        const consts = from + (6 << 20);
        /** @type {number[]} */
        let last = [];
        /** @type {number[]} */
        const now = [];
        const pages = Array.from({ length: 64 }, ()=>[vb + 4096 * random(1024),
            ib + 4096 * random(256), consts, textures + 4096 * random(8192)]).flat();
        /** @param {number} page */
        const ask = page=>{
            if (asked)
            {
                return outOver(lender, page, 4096, into);
            }
            while (head < holds.length && lender.settled(holds[head].lend))
            {
                head++;
            }
            holds = holds.slice(head);
            head = 0;
            return holds.filter(hold=>hold.from < page + 4096 && hold.to > page
                && !lender.settled(hold.lend)).length;
        };
        let found = 0;
        // The reference's questions take far longer: fewer of it, to the same ns a frame.
        const ns = timed(asked ? 20 : 4, ()=>{
            now.length = 0;
            for (let d = 0, v = 0, i = 0; d < 1000; d++)
            {
                const vl = 256 + random(16384);
                now.push(lend(vb + v, vl));
                v += vl;
                const il = 64 + random(2048);
                now.push(lend(ib + i, il));
                i += il;
                now.push(lend(consts + 512 * random(8), 256 + random(256)));
            }
            last.forEach(read);
            const most = Math.floor(now.length * 0.9);
            for (let k = 0; k < most; k++)
            {
                read(now[k]);
            }
            last = now.slice(most);
            for (const page of pages)
            {
                found += ask(page);
            }
        });
        return found < 0 ? NaN : ns;
    },
    // An event sent one way and handled, both sides in this thread: a call told where the
    // tree has one; where it has not (the reference), what a host did instead - a call
    // whose answer nobody needs, settled and dropped.
    'link tell 64 B': ()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 16 });
        let sum = 0;
        const other = lib.openLink(b, { t: { note: (/** @type {string} */ text)=>{
            sum += text.length;
        } } });
        const side = lib.openLink(a, {});
        const text = 'x'.repeat(64);
        const told = typeof side.tell === 'function';
        const ns = timed(200_000, ()=>{
            if (told)
            {
                side.tell('t', 'note', [text]);
                other.pump();
                return;
            }
            side.call('t', 'note', [text]).catch(drop);
            other.pump();
            side.pump();
        });
        return sum < 0 ? NaN : ns;
    },
    // 64 KiB of a thread's own bytes in a call and the handler's answer of their first
    // byte, both sides in this thread: lent once through the stash where the tree lends
    // them, copied into the ring and out again where it does not (the reference).
    'link bytes 64 KiB': async()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 20 });
        const other = lib.openLink(b, { t: { first: (/** @type {Uint8Array} */ bytes)=>bytes[0] } });
        const side = lib.openLink(a, {});
        const bytes = new Uint8Array(65536);
        let sum = 0;
        const add = (/** @type {number} */ first)=>{
            sum += first;
        };
        const ns = timed(20_000, i=>{
            bytes[0] = i;
            side.call('t', 'first', [bytes]).then(add);
            other.pump();
            side.pump();
        });
        await Promise.resolve();
        return sum < 0 ? NaN : ns;
    },
    // A producer filling buffers of 4 KiB to 256 KiB (bytes it made, copied in) and telling
    // each to a reader in its worker, which reads two of its bytes where they lie: filled in
    // a room of the stash taken first (`buffer`) where the tree has one, so it crosses with
    // no copy; where it has not (the reference), in its own bytes, copied into the stash.
    'link filled 4 to 256 KiB': async()=>{
        // A place to gather in as long as its longest value: bytes with no room in the
        // stash cross copied, a record past the ring's longest.
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 16, stash: 4 << 20,
            gather: 512 << 10 });
        const reader = workerOf(`
            let sum = 0;
            const link = lib.openLink(workerData.end, { r: {
                read: bytes=>{
                    sum += bytes[0] + bytes[bytes.length - 1];
                },
                sum: ()=>sum,
            } });
            parentPort.postMessage('ready');
            link.serve();`, { end: a });
        await new Promise(resolve=>reader.once('message', resolve));
        const side = lib.openLink(b, {});
        const own = new Uint8Array(256 << 10);
        const made = Uint8Array.from({ length: 256 << 10 }, (_, k)=>k * 7);
        const tell = toldBy(side);
        const ns = timed(20_000, i=>{
            const length = 4096 << (i % 7);
            const bytes = side.buffer?.(length) ?? own.subarray(0, length);
            bytes.set(made.subarray(0, length));
            tell('r', 'read', [bytes]);
        });
        const sum = side.ask('r', 'sum');
        await reader.terminate();
        return sum < 0 ? NaN : ns;
    },
    // A copy of a 16-word block one thread writes, no write under way: a seqlock's read
    // where the tree has one; where it has not (the reference), what a host did instead -
    // a lock taken and given around the same atomic loads.
    'seqlock read 16 words': ()=>{
        const into = new Int32Array(16);
        let sum = 0;
        if (typeof lib.openSeqlock === 'function')
        {
            const lock = lib.openSeqlock(lib.createSeqlockMemory({ words: 16 }));
            lock.write(Array.from({ length: 16 }, (_, i)=>i));
            const ns = timed(1_000_000, ()=>{
                sum += lock.tryRead(into);
            });
            return sum < 0 ? NaN : ns;
        }
        const words = new Int32Array(new SharedArrayBuffer(68));
        const ns = timed(1_000_000, ()=>{
            while (Atomics.compareExchange(words, 0, 0, 1) !== 0)
            {
                // Taken by nobody else here: a lock's free path.
            }
            for (let i = 0; i < 16; i++)
            {
                into[i] = Atomics.load(words, 1 + i);
            }
            Atomics.store(words, 0, 0);
            sum += into[0];
        });
        return sum < 0 ? NaN : ns;
    },
    // A write of one page marked where its stamps are there already: the hot path, a
    // guest buffer written again and again. The reference: the host's map of arrays.
    'stamps mark 4 KiB': async()=>{
        const stamps = await stampsOver();
        return timed(1_000_000, i=>stamps.mark(((i * 40_503) & 0xfff) << 12, 4096));
    },
    // A texture's upload: 256 KiB, five blocks from a byte inside a page.
    'stamps mark 256 KiB': async()=>{
        const stamps = await stampsOver();
        return timed(100_000, i=>stamps.mark((((i * 40_503) & 0x3f) << 18) + 100, 256 << 10));
    },
    // A watcher of 16 MiB that looks each frame: one page of it written, or none.
    'stamps take 16 MiB, 1 page changed': async()=>{
        const stamps = await stampsOver();
        const watcher = stamps.watch(16 << 20, 16 << 20);
        const into = new Uint32Array(4096);
        let sum = 0;
        const ns = timed(20_000, i=>{
            stamps.mark((16 << 20) + (((i * 40_503) & 0xfff) << 12), 4);
            sum += watcher.take(into);
        });
        return sum < 0 ? NaN : ns;
    },
    'stamps take 16 MiB, nothing changed': async()=>{
        const stamps = await stampsOver();
        const watcher = stamps.watch(16 << 20, 16 << 20);
        const into = new Uint32Array(4096);
        stamps.mark(16 << 20, 16 << 20);
        watcher.take(into);
        let sum = 0;
        const ns = timed(20_000, ()=>{
            sum += watcher.take(into);
        });
        return sum < 0 ? NaN : ns;
    },
    // The words' lock taken and given with no other thread at it: the guest's and
    // a host's free path, one compare-exchange and one exchange. The reference: the
    // same lock written by hand (`HAND_LOCK`).
    'words lock uncontended': ()=>{
        const step = lockOver(new SharedArrayBuffer(16));
        return timed(1_000_000, step);
    },
    // The same with a worker taking and giving it as fast: each take may wait.
    'words lock contended, 2 threads': async()=>{
        const buffer = new SharedArrayBuffer(16);
        const step = lockOver(buffer);
        const taker = workerOf(LOCK_TAKER, { buffer });
        await new Promise(resolve=>taker.once('message', resolve));
        const ns = timed(200_000, step);
        Atomics.store(new Int32Array(buffer), 3, 1);
        await new Promise(resolve=>taker.once('message', resolve));
        await taker.terminate();
        return ns;
    },
    // Three writer threads writing 32-byte records into one ring, this thread its
    // reader: a record read, the time of each. A ring of many writers where the tree
    // has one; the reference: a ring of one writer each write of which takes a lock.
    'writers ring 3 writers 32 B': async()=>{
        const many = typeof lib.openWritersRing === 'function';
        const ring = lib.createRingMemory({ capacity: 1 << 14, ...(many ? { mode: 'writers' }
            : {}) });
        const stop = new SharedArrayBuffer(8);
        const writers = [0, 1, 2].map(()=>workerOf(RING_WRITER, { ring, stop }));
        await Promise.all(writers.map(writer=>new Promise(resolve=>writer.once('message',
            resolve))));
        const reader = many ? lib.openWritersRing(ring) : lib.openRing(ring);
        let sum = 0;
        const take = (/** @type {Uint8Array} */ record)=>{
            sum += record.length;
        };
        const ns = timed(200_000, ()=>{
            while (reader.drain(take, 1) === 0)
            {
                // Spun: the writers are never far.
            }
        });
        Atomics.store(new Int32Array(stop), 0, 1);
        await Promise.all(writers.map(writer=>new Promise(resolve=>writer.once('message',
            resolve))));
        await Promise.all(writers.map(writer=>writer.terminate()));
        return sum < 0 ? NaN : ns;
    },
    // A blocking ask of a link whose other side answers in its worker.
    'link ask round trip': async()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 16 });
        const server = workerOf(`
            const link = lib.openLink(workerData.end, { echo: { back: value=>value } });
            parentPort.postMessage('ready');
            link.serve();`, { end: a });
        await new Promise(resolve=>server.once('message', resolve));
        const link = lib.openLink(b, {});
        const ns = timed(50_000, i=>link.ask('echo', 'back', [i]));
        await server.terminate();
        return ns;
    },
    // A blocking ask of three numbers whose other side, in its worker, answers their sum:
    // a method of a fixed schema where the tree declares one (`methods`), in place where its
    // slot holds them, a reference's value call where it does not.
    'link ask 3 numbers': ()=>askSum(8),
    // The same with slots of 16 bytes, which the 24 of its arguments do not fit: a record of
    // their bytes where the tree declares the method, a value call where it does not.
    'link ask 3 numbers, record': ()=>askSum(4),
    // Bursts of 32 calls told to a side handling them in its worker, a round trip every 64
    // bursts so the sender waits for it: told each in one record where the tree has
    // `tellEach`, told one by one where it has not (`toldBy`, the reference). Ns a call.
    'link tell burst 32': async()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 18 });
        const server = workerOf(`
            let sum = 0;
            const link = lib.openLink(workerData.end, { t: { note: (x, y)=>{
                sum += x + y;
            }, sum: ()=>sum } });
            parentPort.postMessage('ready');
            link.serve();`, { end: a });
        await new Promise(resolve=>server.once('message', resolve));
        const link = lib.openLink(b, {});
        const lists = Array.from({ length: 32 }, (_, k)=>[0, k]);
        const each = typeof link.tellEach === 'function';
        const tell = toldBy(link);
        let sum = 0;
        const ns = timed(2_000, i=>{
            if (each)
            {
                for (const list of lists)
                {
                    list[0] = i;
                }
                link.tellEach('t', 'note', lists);
            }
            else
            {
                for (let k = 0; k < 32; k++)
                {
                    tell('t', 'note', [i, k]);
                }
            }
            if ((i & 63) === 63)
            {
                sum += link.ask('t', 'sum', []);
            }
        }) / 32;
        await server.terminate();
        return sum < 0 ? NaN : ns;
    },
    // Eight calls in place out at once to a side answering them in its worker, each
    // answer read as it comes: ns a call.
    'link answers burst 8': async()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 16, words: 2, slots: 8 });
        const server = workerOf(`
            const link = lib.openLink(workerData.end, {}, { words: (request, answer)=>{
                answer[0] = request[0] + 1;
                return 4;
            } });
            parentPort.postMessage('ready');
            link.serve();`, { end: a });
        await new Promise(resolve=>server.once('message', resolve));
        const link = lib.openLink(b, {});
        const request = new Uint8Array(8);
        const got = { answers: 0, sum: 0 };
        const read = (/** @type {Uint8Array} */ answer)=>{
            got.answers++;
            got.sum += answer[0];
        };
        // Answers settled by the pump count as nothing handled: asked before each wait.
        const ready = ()=>got.answers >= 8;
        const ns = timed(10_000, i=>{
            got.answers = 0;
            for (let k = 0; k < 8; k++)
            {
                request[0] = (i + k) & 0x7f;
                link.callBytes(request, read);
            }
            // A wait of a reference's bell, as `idle` makes it: the count taken first.
            while (!ready())
            {
                const seen = link.bell.seen();
                if (link.pump() === 0 && !ready())
                {
                    link.bell.wait(seen, 1000);
                }
            }
        }) / 8;
        await server.terminate();
        return got.sum < 0 ? NaN : ns;
    },
    // The same three numbers asked in place: the words the request's bytes are, answered
    // by the other side's words handler in its worker - the path a protocol of words takes.
    'link askBytes 12 B': async()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 16 });
        const server = workerOf(`
            const link = lib.openLink(workerData.end, {}, { words: (request, answer)=>{
                answer[0] = request[0] + request[1] + request[2];
                return 4;
            } });
            parentPort.postMessage('ready');
            link.serve();`, { end: a });
        await new Promise(resolve=>server.once('message', resolve));
        const link = lib.openLink(b, {});
        const request = new Int32Array(3);
        request[1] = 2;
        request[2] = 3;
        const bytes = new Uint8Array(request.buffer);
        let sum = 0;
        const read = (/** @type {Uint8Array} */ answer)=>answer[0];
        const ns = timed(50_000, i=>{
            request[0] = i;
            sum += link.askBytes(bytes, read);
        });
        await server.terminate();
        return sum < 0 ? NaN : ns;
    },
    // The same call with both sides in one thread, the server answering in place as the
    // asker waits (a server of this thread): the two sides' own work with no handoff
    // between cores, whose spread hid a 15% slower path across threads.
    'link askBytes 12 B, one thread': async()=>{
        const { a, b } = lib.createLinkMemory({ capacity: 1 << 16 });
        /** @param {Int32Array} request @param {Int32Array} answer */
        const words = (request, answer)=>{
            answer[0] = request[0] + request[1] + request[2];
            return 4;
        };
        const server = lib.openLink(a, {}, { words });
        const link = lib.openLink(b, {});
        const request = new Int32Array(3);
        request[1] = 2;
        request[2] = 3;
        const bytes = new Uint8Array(request.buffer);
        let sum = 0;
        const read = (/** @type {Uint8Array} */ answer)=>answer[0];
        const ns = timed(200_000, i=>{
            request[0] = i;
            sum += link.askBytes(bytes, read);
        });
        link.close();
        server.close();
        return sum < 0 ? NaN : ns;
    },
};

if (process.argv.includes('--list'))
{
    process.stdout.write(`${JSON.stringify(Object.keys(workloads))}\n`);
    process.exit(0);
}
/** @type {Record<string, number>} */
const measured = {};
for (const [name, workload] of Object.entries(workloads))
{
    if (only.size === 0 || only.has(name))
    {
        // A workload of what this tree does not have answers null and is left out.
        const ns = await workload();
        if (ns !== null)
        {
            measured[name] = ns;
        }
    }
}
process.stdout.write(`${JSON.stringify(measured)}\n`);
process.exit(0);
