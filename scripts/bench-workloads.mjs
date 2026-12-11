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
 *   node scripts/bench-workloads.mjs <root> [workload, ...]
 *
 * Prints one JSON object: ns an operation by workload.
 */

import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A path made a file URL: a URL's pathname is no path on Windows (`/C:/...`).
const root = pathToFileURL(`${process.argv[2]
    ?? fileURLToPath(new URL('..', import.meta.url))}/`).href;
const only = new Set(process.argv.slice(3));
const lib = await import(`${root}src/index.js`);
const RUNS = 5;

/**
 * The median ns an operation of `step` over `count` operations, after a
 * warm-up of as many.
 *
 * @param {number} count @param {(i: number) => void} step
 */
const timed = (count, step)=>{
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

/** A worker over `root`'s library, running `body` with `lib` and `workerData`. @param {string} body @param {any} data */
const workerOf = (body, data)=>new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.root + 'src/index.js').then(lib=>{ ${body} });`,
{ eval: true, workerData: { root, ...data } });

/**
 * A lending of `stash` bytes and `data` bytes to lend from in one memory, its two
 * sides in this thread, each of an identity of its own.
 *
 * @param {number} stash @param {number} data
 */
const lendingOf = (stash, data)=>{
    const slots = 1024;
    const bytes = lib.lendingBytes({ slots, stash });
    const memory = new WebAssembly.Memory({ initial: Math.ceil((bytes + data) / 65536) + 1,
        maximum: Math.ceil((bytes + data) / 65536) + 1, shared: true });
    const lending = lib.createLendingMemory({ memory, at: 0, slots, stash });
    const table = lib.openIdentities({ memory: new SharedArrayBuffer(lib.identitiesBytes(4)),
        at: 0, count: 4 });
    return { from: Math.ceil(bytes / 64) * 64,
        lender: lib.openLender(lending, {}, { identity: table.join() }),
        borrower: lib.openBorrower(lending, {}, { identity: table.join() }) };
};

/** @type {Record<string, () => Promise<number> | number>} */
const workloads = {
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
    'account take and give': ()=>{
        const account = lib.openAccount(lib.createAccountMemory({ limit: 1 << 30,
            kinds: { guest: 1 << 30 } }));
        return timed(1_000_000, ()=>{
            account.take(4096, 'guest');
            account.give(4096, 'guest');
        });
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
        const drop = ()=>{};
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
};

/** @type {Record<string, number>} */
const measured = {};
for (const [name, workload] of Object.entries(workloads))
{
    if (only.size === 0 || only.has(name))
    {
        measured[name] = await workload();
    }
}
process.stdout.write(`${JSON.stringify(measured)}\n`);
process.exit(0);
