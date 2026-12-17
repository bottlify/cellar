/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Each contract of Cellar against the same behaviour written in plain JS - the
 * way a JS developer would write it with what the platform gives (promises,
 * `postMessage` over a `MessagePort`, `structuredClone`, arrays, a `Map`, a
 * `Set`) - not against an older Cellar. Same bytes delivered, same order kept:
 * a call answered, a burst handled in order, a record read whole by the other
 * thread, a copy that stays as it was at the hand-over.
 *
 * Every arm of every pair is set up once (its workers started and warmed), then
 * timed round by round in this one process, the arms of a pair in an order
 * turned each round, so what the machine does meanwhile falls on all alike.
 * Printed for each arm: the median ns an operation over the rounds and its
 * quartiles; the collections this thread made during the timed rounds, a
 * million operations; and the bytes an operation allocates on this thread in
 * the steady state (V8's sampling heap profiler, `src/allocation.fixture.js`,
 * a separate pass after the rounds). A worker's own bytes are not counted:
 * the profiler samples the thread it runs on.
 *
 *   node scripts/bench-vs-js.mjs [--rounds n] [--only text] [--json]
 *
 * `--only` keeps the pairs whose name holds the text; `--json` prints every
 * round's raw value as well.
 */

import { MessageChannel, Worker } from 'node:worker_threads';
import { PerformanceObserver } from 'node:perf_hooks';
import { availableParallelism, cpus, loadavg } from 'node:os';
import { bytesPerCall } from '../src/allocation.fixture.js';
import * as lib from '../src/index.js';
import { createStampsTable, openStampsTable, stampsTableBytes } from '../src/stamps.js';

const argv = process.argv.slice(2);
/** @param {string} flag @param {string} fallback */
const option = (flag, fallback)=>{
    const at = argv.indexOf(flag);
    return at < 0 ? fallback : argv[at + 1];
};
const ROUNDS = Number(option('--rounds', '9'));
const ONLY = option('--only', '');
const JSON_OUT = argv.includes('--json');
const LIB = new URL('../src/index.js', import.meta.url).href;

/**
 * One arm: `run(n)` makes `n` operations, answering a promise where the arm waits
 * on its event loop; `close` ends what it started.
 *
 * @typedef {{ run: (n: number) => (Promise<unknown> | void), close?: () => unknown }} Arm
 * @typedef {{ name: string, unit: string, count: number,
 *     arms: Record<string, () => Promise<Arm>> }} Pair
 */

/**
 * A worker running `body` with `workerData` and, as `lib`, Cellar, once it loaded.
 *
 * @param {string} body @param {any} [data] @param {readonly any[]} [transfer]
 */
const workerOf = (body, data = {}, transfer = [])=>new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.lib).then(lib=>{ ${body} });`,
{ eval: true, workerData: { lib: LIB, ...data }, transferList: /** @type {any} */ (transfer) });

/** The worker's first message: it is ready. @param {Worker} worker */
const ready = worker=>new Promise(resolve=>worker.once('message', resolve));

/**
 * A plain JS request and reply over a `MessagePort` a worker answers on: each
 * call posts its arguments and awaits the next reply, the port keeping the order;
 * `next` awaits the next reply with nothing posted.
 *
 * @param {string} answer  the worker's answer to a message `m`, posted back where it is
 *     not undefined; `sum`, `count` and `until` are the worker's to keep
 */
const portCalls = async answer=>{
    const { port1, port2 } = new MessageChannel();
    const worker = workerOf(`
        const port = workerData.port;
        let sum = 0;
        let count = 0;
        let until = -1;
        port.on('message', m=>{
            const reply = ${answer};
            if (reply !== undefined)
            {
                port.postMessage(reply);
            }
        });
        parentPort.postMessage('ready');`, { port: port2 }, [port2]);
    await ready(worker);
    /** @type {((value: any) => void)[]} */
    const waiting = [];
    let head = 0;
    port1.on('message', value=>{
        const resolve = waiting[head];
        waiting[head++] = /** @type {any} */ (undefined);
        if (head === waiting.length)
        {
            waiting.length = 0;
            head = 0;
        }
        resolve(value);
    });
    return {
        /** @param {any} message @returns {Promise<any>} */
        call: message=>new Promise(resolve=>{
            waiting.push(resolve);
            port1.postMessage(message);
        }),
        /** @returns {Promise<any>} */
        next: ()=>new Promise(resolve=>{
            waiting.push(resolve);
        }),
        port: port1,
        close: ()=>{
            port1.close();
            return worker.terminate();
        },
    };
};

/**
 * Where every arm adds what it read, printed at the end: an answer nobody reads is
 * one an optimising compiler may leave unmade.
 */
const sink = { value: 0 };

/**
 * A method's schema, as both sides of a link declare it.
 *
 * @typedef {Record<string, Record<string, { args: ('f64' | 'string')[], answer: 'f64' }>>}
 *     Methods
 */
/** A method of three numbers answering a number. @type {Methods} */
const SUM = { k: { add: { args: ['f64', 'f64', 'f64'], answer: 'f64' } } };
/** A method of a string and a number. @type {Methods} */
const NAMED = { k: { named: { args: ['string', 'f64'], answer: 'f64' } } };
const NAMES = ['texture/rgba8', 'mesh/positions', 'shader/vs_main', 'buffer/uniforms'];

/** @type {Pair[]} */
const pairs = [
    {
        name: 'link ask, one thread',
        unit: 'a call of 3 numbers answered',
        count: 100_000,
        arms: {
            cellar: async()=>{
                const { a, b } = lib.createLinkMemory({ capacity: 1 << 16 });
                const server = lib.openLink(a, { k: { add: (/** @type {number} */ x,
                    /** @type {number} */ y, /** @type {number} */ z)=>x + y + z } });
                const link = lib.openLink(b, {});
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += link.ask('k', 'add', [i, 2, 3]);
                        }
                    },
                    close: ()=>{
                        link.close();
                        server.close();
                        return sink.value;
                    },
                };
            },
            'plain JS: a promise and a closure a call': async()=>{
                const handlers = { add: (/** @type {number} */ x, /** @type {number} */ y,
                    /** @type {number} */ z)=>x + y + z };
                /** @param {number} x @param {number} y @param {number} z */
                const ask = (x, y, z)=>new Promise(resolve=>resolve(handlers.add(x, y, z)));
                return {
                    run: async n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += await ask(i, 2, 3);
                        }
                    },
                };
            },
        },
    },
    {
        name: 'link ask across threads, fixed schema',
        unit: 'a call of 3 numbers answered by a worker',
        count: 20_000,
        arms: {
            cellar: async()=>{
                // Slots of 8 words: the three numbers asked in place.
                const { a, b } = lib.createLinkMemory({ capacity: 1 << 16, words: 8 });
                const worker = workerOf(`
                    const link = lib.openLink(workerData.end, { k: { add: (x, y, z)=>x + y + z } },
                        { methods: workerData.methods });
                    parentPort.postMessage('ready');
                    link.serve();`, { end: a, methods: SUM });
                await ready(worker);
                const link = lib.openLink(b, {}, { methods: SUM });
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += link.ask('k', 'add', [i, 2, 3]);
                        }
                    },
                    close: ()=>worker.terminate(),
                };
            },
            'plain JS: postMessage of the arguments, reply on a MessagePort': async()=>{
                const port = await portCalls('m.x + m.y + m.z');
                return {
                    run: async n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += await port.call({ x: i, y: 2, z: 3 });
                        }
                    },
                    close: port.close,
                };
            },
        },
    },
    {
        name: 'link tellEach, burst of 32',
        unit: 'a burst of 32 calls of 2 numbers handled in order by a worker',
        count: 2_000,
        arms: {
            cellar: async()=>{
                const { a, b } = lib.createLinkMemory({ capacity: 1 << 18 });
                const worker = workerOf(`
                    let sum = 0;
                    const link = lib.openLink(workerData.end, { t: {
                        note: (x, y)=>{ sum = (sum * 31 + x + y) | 0; },
                        sum: ()=>sum } });
                    parentPort.postMessage('ready');
                    link.serve();`, { end: a });
                await ready(worker);
                const link = lib.openLink(b, {});
                const lists = Array.from({ length: 32 }, (_, k)=>[0, k]);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            for (const list of lists)
                            {
                                list[0] = i;
                            }
                            link.tellEach('t', 'note', lists);
                        }
                        // Handled: the worker's sum, asked behind the bursts.
                        link.ask('t', 'sum', []);
                    },
                    close: ()=>worker.terminate(),
                };
            },
            'plain JS: 32 postMessage calls': async()=>{
                const port = await portCalls(`m === 'sum' ? sum
                    : (sum = (sum * 31 + m[0] + m[1]) | 0, undefined)`);
                return {
                    run: async n=>{
                        for (let i = 0; i < n; i++)
                        {
                            for (let k = 0; k < 32; k++)
                            {
                                port.port.postMessage([i, k]);
                            }
                        }
                        await port.call('sum');
                    },
                    close: port.close,
                };
            },
        },
    },
    {
        name: 'ring 64 B across threads',
        unit: 'a record of 64 B written, read whole by a worker and released',
        count: 50_000,
        arms: {
            cellar: async()=>{
                const memory = lib.createRingMemory({ capacity: 1 << 16 });
                const target = new Int32Array(new SharedArrayBuffer(4));
                const worker = workerOf(`
                    const ring = lib.openRing(workerData.memory);
                    const target = new Int32Array(workerData.target);
                    let count = 0;
                    let sum = 0;
                    parentPort.postMessage('ready');
                    for (;;)
                    {
                        const seen = ring.bell.seen();
                        let got = 0;
                        for (let at = ring.peekAt(); at !== null; at = ring.peekAt())
                        {
                            sum += at.bytes[at.at] + at.length;
                            ring.release();
                            got++;
                        }
                        count += got;
                        if (got > 0 && count === Atomics.load(target, 0))
                        {
                            parentPort.postMessage(sum);
                        }
                        if (got === 0)
                        {
                            ring.bell.wait(seen);
                        }
                    }`, { memory, target: target.buffer });
                await ready(worker);
                const ring = lib.openRing(memory);
                const record = new Uint8Array(64);
                let total = 0;
                return {
                    run: n=>{
                        total += n;
                        Atomics.store(target, 0, total);
                        const read = ready(worker);
                        for (let i = 0; i < n; i++)
                        {
                            record[0] = i;
                            ring.writeWaiting(record);
                        }
                        return read;
                    },
                    close: ()=>worker.terminate(),
                };
            },
            ...Object.fromEntries([false, true].map(transfer=>[
                transfer ? 'plain JS: postMessage of a fresh 64 B Uint8Array, transferred'
                    : 'plain JS: postMessage of a 64 B Uint8Array, copied',
                async()=>{
                    // The worker answers only once it read the count it was told.
                    const port = await portCalls(`m.until !== undefined
                        ? (until = m.until, undefined)
                        : (sum += m[0] + m.length, ++count === until ? sum : undefined)`);
                    const record = new Uint8Array(64);
                    let total = 0;
                    return {
                        run: async n=>{
                            total += n;
                            port.port.postMessage({ until: total });
                            const read = port.next();
                            for (let i = 0; i < n; i++)
                            {
                                if (transfer)
                                {
                                    const fresh = new Uint8Array(64);
                                    fresh[0] = i;
                                    port.port.postMessage(fresh, [fresh.buffer]);
                                }
                                else
                                {
                                    record[0] = i;
                                    port.port.postMessage(record);
                                }
                            }
                            await read;
                        },
                        close: port.close,
                    };
                }])),
        },
    },
    {
        name: 'lending 64 KiB',
        unit: '64 KiB handed over, read by the other side, the range safe to write again',
        count: 5_000,
        arms: {
            cellar: async()=>{
                const slots = 64;
                const stash = 1 << 18;
                const bytes = lib.lendingBytes({ slots, stash });
                const from = Math.ceil(bytes / 65536) * 65536;
                const pages = from / 65536 + 2;
                const memory = new WebAssembly.Memory({ initial: pages, maximum: pages,
                    shared: true });
                const lending = lib.createLendingMemory({ memory, at: 0, slots, stash });
                const table = lib.openIdentities({ memory: new SharedArrayBuffer(
                    lib.identitiesBytes({ count: 4 })), at: 0, count: 4 });
                const lender = lib.openLender(lending, {}, { identity: table.join() });
                const borrower = lib.openBorrower(lending, {}, { identity: table.join() });
                const into = new Uint8Array(65536);
                const source = new Uint8Array(memory.buffer, from, 65536);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            source[0] = i;
                            borrower.expect(lender.lend(from, 65536));
                            borrower.readInto(from, 65536, into);
                            borrower.finish();
                            lender.claim(from, 65536);
                            sink.value += into[0];
                        }
                    },
                };
            },
            'plain JS: slice() and postMessage, transferred': async()=>{
                const { port1, port2 } = new MessageChannel();
                const source = new Uint8Array(65536);
                /** @type {() => void} */
                let arrived = ()=>{};
                let left = 0;
                port2.on('message', (/** @type {Uint8Array} */ copy)=>{
                    sink.value += copy[0];
                    if (--left === 0)
                    {
                        arrived();
                    }
                });
                return {
                    run: n=>new Promise(resolve=>{
                        arrived = ()=>resolve(sink.value);
                        left = n;
                        for (let i = 0; i < n; i++)
                        {
                            source[0] = i;
                            const copy = source.slice();
                            port1.postMessage(copy, [copy.buffer]);
                        }
                    }),
                    close: ()=>{
                        port1.close();
                    },
                };
            },
            'plain JS: structuredClone': async()=>{
                const source = new Uint8Array(65536);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            source[0] = i;
                            sink.value += structuredClone(source)[0];
                        }
                    },
                };
            },
        },
    },
    {
        name: 'journal commit 16 B',
        unit: 'a record of 16 B kept, the oldest given up past 4096',
        count: 1_000_000,
        arms: {
            cellar: async()=>{
                const journal = lib.openJournal(lib.createJournalMemory({ records: 4096,
                    bytes: 1 << 20 }));
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            const draft = journal.draft(16);
                            draft.setUint32(0, i, true);
                            draft.setFloat64(8, i, true);
                            journal.commit();
                        }
                    },
                };
            },
            'plain JS: an object pushed, the array cut at 4096': async()=>{
                /** @type {{ kind: number, value: number }[]} */
                const log = [];
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            if (log.length === 4096)
                            {
                                log.length = 0;
                            }
                            log.push({ kind: i, value: i });
                        }
                    },
                };
            },
            'plain JS: an object into a ring of 4096 slots': async()=>{
                /** @type {({ kind: number, value: number } | undefined)[]} */
                const ring = new Array(4096).fill(undefined);
                let next = 0;
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            ring[next++ & 4095] = { kind: i, value: i };
                        }
                    },
                };
            },
        },
    },
    {
        name: 'dictionary intern',
        unit: 'a short string interned (1024 held, each looked up again)',
        count: 1_000_000,
        arms: {
            cellar: async()=>{
                const names = lib.openDictionary(lib.createDictionaryMemory({ entries: 4096,
                    bytes: 1 << 18 }), { identity: lib.openIdentities({
                    memory: new SharedArrayBuffer(lib.identitiesBytes({ count: 2 })), at: 0,
                    count: 2 })
                    .join() });
                const texts = Array.from({ length: 1024 }, (_, k)=>`name/${k}`);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += names.intern(texts[i & 1023]);
                        }
                    },
                };
            },
            'plain JS: Map<string, number>': async()=>{
                /** @type {Map<string, number>} */
                const map = new Map();
                const texts = Array.from({ length: 1024 }, (_, k)=>`name/${k}`);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            const text = texts[i & 1023];
                            let word = map.get(text);
                            if (word === undefined)
                            {
                                word = map.size + 1;
                                map.set(text, word);
                            }
                            sink.value += word;
                        }
                    },
                };
            },
        },
    },
    {
        name: 'stamps over 16 MiB',
        unit: 'a 4 KiB write marked; every 16th, the pages written since taken',
        count: 200_000,
        arms: {
            cellar: async()=>{
                const pages = 4096;
                const stamps = openStampsTable(createStampsTable({ pages,
                    memory: new SharedArrayBuffer(stampsTableBytes({ pages })), at: 0 }));
                const watcher = stamps.watch(0, 16 << 20);
                const into = new Uint32Array(4096);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            stamps.mark(((i * 40_503) & 0xfff) << 12, 4096);
                            if ((i & 15) === 15)
                            {
                                sink.value += watcher.take(into);
                            }
                        }
                    },
                };
            },
            'plain JS: a Set of dirty page numbers': async()=>{
                /** @type {Set<number>} */
                const dirty = new Set();
                const into = new Uint32Array(4096);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            dirty.add((i * 40_503) & 0xfff);
                            if ((i & 15) === 15)
                            {
                                let k = 0;
                                for (const page of dirty)
                                {
                                    into[k++] = page;
                                }
                                dirty.clear();
                                sink.value += k;
                            }
                        }
                    },
                };
            },
        },
    },
    {
        name: 'seqlock 16 words',
        unit: 'a block of 16 words written and read whole by its reader',
        count: 200_000,
        arms: {
            cellar: async()=>{
                const lock = lib.openSeqlock(lib.createSeqlockMemory({ words: 16 }));
                const from = Array.from({ length: 16 }, (_, k)=>k);
                const into = new Int32Array(16);
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            from[0] = i;
                            lock.write(from);
                            lock.tryRead(into);
                            sink.value += into[0];
                        }
                    },
                };
            },
            'plain JS: a snapshot object posted': async()=>{
                const { port1, port2 } = new MessageChannel();
                const words = new Int32Array(16);
                /** @type {() => void} */
                let arrived = ()=>{};
                let left = 0;
                port2.on('message', (/** @type {{ words: Int32Array }} */ snapshot)=>{
                    sink.value += snapshot.words[0];
                    if (--left === 0)
                    {
                        arrived();
                    }
                });
                return {
                    run: n=>new Promise(resolve=>{
                        arrived = ()=>resolve(sink.value);
                        left = n;
                        for (let i = 0; i < n; i++)
                        {
                            words[0] = i;
                            port1.postMessage({ words });
                        }
                    }),
                    close: ()=>{
                        port1.close();
                    },
                };
            },
        },
    },
    {
        name: 'cache put and hit 256 B',
        unit: 'a body of 256 B put over one of 1024 names, and one found and read',
        count: 100_000,
        arms: {
            cellar: async()=>{
                /** @type {any} */
                let reader = null;
                const keeper = await lib.openKeeper({ budget: 64 << 20, segmentBytes: 1 << 20,
                    disk: null });
                reader = lib.createReader({ shared: keeper.shared, keeper: {
                    reserve: keeper.reserve, ownThread: true,
                    raise: (/** @type {string} */ name)=>keeper.raise(name),
                    raiseLater: (/** @type {string} */ name)=>{
                        keeper.raise(name);
                    },
                    drop: (/** @type {string} */ name)=>{
                        keeper.drop(name);
                    } } });
                const body = new Uint8Array(256);
                const names = Array.from({ length: 1024 }, (_, k)=>`body/${k}`);
                names.forEach(name=>reader.put(name, body));
                const first = (/** @type {Uint8Array} */ got)=>got[0];
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            body[0] = i;
                            reader.put(names[i & 1023], body);
                            sink.value += reader.with(names[(i * 7) & 1023], first);
                        }
                    },
                    close: ()=>keeper.close(),
                };
            },
            'plain JS: a Map LRU of ArrayBuffers, 64 MiB': async()=>{
                const budget = 64 << 20;
                /** @type {Map<string, ArrayBuffer>} */
                const lru = new Map();
                let held = 0;
                /** @param {string} name @param {Uint8Array} bytes */
                const put = (name, bytes)=>{
                    const old = lru.get(name);
                    if (old !== undefined)
                    {
                        lru.delete(name);
                        held -= old.byteLength;
                    }
                    const copy = bytes.slice().buffer;
                    lru.set(name, copy);
                    held += copy.byteLength;
                    for (const [oldest, buffer] of lru)
                    {
                        if (held <= budget)
                        {
                            break;
                        }
                        lru.delete(oldest);
                        held -= buffer.byteLength;
                    }
                };
                /** @param {string} name */
                const hit = name=>{
                    const buffer = lru.get(name);
                    if (buffer === undefined)
                    {
                        return 0;
                    }
                    lru.delete(name);
                    lru.set(name, buffer);
                    return new Uint8Array(buffer)[0];
                };
                const body = new Uint8Array(256);
                const names = Array.from({ length: 1024 }, (_, k)=>`body/${k}`);
                names.forEach(name=>put(name, body));
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            body[0] = i;
                            put(names[i & 1023], body);
                            sink.value += hit(names[(i * 7) & 1023]);
                        }
                    },
                };
            },
        },
    },
    {
        name: 'link ask across threads, a string',
        unit: 'a call of a short string and a number answered by a worker',
        count: 20_000,
        arms: {
            cellar: async()=>{
                // Slots of 16 words: a name of up to 15 characters and the number in place.
                const { a, b } = lib.createLinkMemory({ capacity: 1 << 16, words: 16 });
                const worker = workerOf(`
                    const link = lib.openLink(workerData.end, { k: {
                        named: (name, x)=>name.length + x } }, { methods: workerData.methods });
                    parentPort.postMessage('ready');
                    link.serve();`, { end: a, methods: NAMED });
                await ready(worker);
                const link = lib.openLink(b, {}, { methods: NAMED });
                return {
                    run: n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += link.ask('k', 'named', [NAMES[i & 3], i]);
                        }
                    },
                    close: ()=>worker.terminate(),
                };
            },
            'plain JS: postMessage of an object with a string, reply on a MessagePort': async()=>{
                const port = await portCalls('m.name.length + m.x');
                return {
                    run: async n=>{
                        for (let i = 0; i < n; i++)
                        {
                            sink.value += await port.call({ name: NAMES[i & 3], x: i });
                        }
                    },
                    close: port.close,
                };
            },
        },
    },
];

/** The value a share `at` of the way up. @param {number[]} values @param {number} at */
const quantile = (values, at)=>[...values].sort((x, y)=>x - y)[Math.round((values.length - 1)
    * at)];

/** @type {{ start: number }[]} */
const collections = [];
const observer = new PerformanceObserver(list=>{
    for (const entry of list.getEntries())
    {
        collections.push({ start: entry.startTime });
    }
});
observer.observe({ entryTypes: ['gc'] });

const chosen = pairs.filter(pair=>pair.name.includes(ONLY));
const before = loadavg();
const startedAt = new Date().toISOString();
/** @type {{ pair: Pair, arms: { name: string, arm: Arm, ns: number[],
 *     windows: [number, number][], bytes: number, gcs: number }[] }[]} */
const results = [];
for (const pair of chosen)
{
    const arms = [];
    for (const [name, make] of Object.entries(pair.arms))
    {
        const arm = await make();
        // Warmed: the code compiled, the workers' too, before a round is timed.
        await arm.run(pair.count);
        arms.push({ name, arm, ns: /** @type {number[]} */ ([]),
            windows: /** @type {[number, number][]} */ ([]), bytes: NaN, gcs: 0 });
    }
    results.push({ pair, arms });
}
for (let round = 0; round < ROUNDS; round++)
{
    for (const { pair, arms } of results)
    {
        // The arms' order turned each round: the first after a pause is no arm's own.
        for (let k = 0; k < arms.length; k++)
        {
            const one = arms[(k + round) % arms.length];
            const started = performance.now();
            await one.arm.run(pair.count);
            const ended = performance.now();
            one.ns.push((ended - started) * 1e6 / pair.count);
            one.windows.push([started, ended]);
        }
    }
}
// The collections' entries come on a later turn.
await new Promise(resolve=>setTimeout(resolve, 100));
for (const { arms } of results)
{
    for (const one of arms)
    {
        one.gcs = collections.filter(({ start })=>one.windows.some(([from, to])=>start >= from
            && start < to)).length;
    }
}
const BATCH = 16;
for (const { arms } of results)
{
    for (const one of arms)
    {
        const first = one.arm.run(1);
        const awaits = first instanceof Promise;
        await first;
        one.bytes = await bytesPerCall(()=>one.arm.run(BATCH), { calls: 128,
            empty: awaits ? undefined : ()=>undefined }) / BATCH;
    }
}
const after = loadavg();
for (const { arms } of results)
{
    for (const one of arms)
    {
        await one.arm.close?.();
    }
}
observer.disconnect();
console.log(`(what the arms read adds up to ${sink.value})`);

console.log(`Cellar against plain JS - ${startedAt}, Node ${process.version},`
    + ` ${availableParallelism()} CPUs (${cpus()[0]?.model ?? 'not recorded'}), load average`
    + ` ${before.map(n=>n.toFixed(2)).join(' ')} before and`
    + ` ${after.map(n=>n.toFixed(2)).join(' ')} after, ${ROUNDS} rounds`);
console.log('| Pair | Arm | ns/op median | quartiles | to Cellar | bytes/op | GCs per 1M ops |');
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
for (const { pair, arms } of results)
{
    const cellar = quantile(arms[0].ns, 0.5);
    for (const one of arms)
    {
        const median = quantile(one.ns, 0.5);
        const ops = pair.count * ROUNDS;
        console.log(`| ${pair.name} (${pair.unit}) | ${one.name} | ${median.toFixed(1)}`
            + ` | ${quantile(one.ns, 0.25).toFixed(1)} - ${quantile(one.ns, 0.75).toFixed(1)}`
            + ` | ${one === arms[0] ? '1' : (median / cellar).toFixed(2)}`
            + ` | ${one.bytes.toFixed(1)} | ${(one.gcs * 1e6 / ops).toFixed(1)} |`);
    }
}
if (JSON_OUT)
{
    console.log(JSON.stringify(results.map(({ pair, arms })=>({ pair: pair.name,
        count: pair.count, arms: arms.map(({ name, ns, bytes, gcs })=>({ name, ns, bytes,
            gcs })) }))));
}
process.exit(0);
