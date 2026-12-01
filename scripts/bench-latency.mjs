/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The keeper's tail latency, its work per pass, and the memory a host must
 * give it, under a mixed load and under pressure: hits, writes that make
 * room, a take of the account the cache must make room for, cold bodies
 * raised from the disk, sweeps, and a full maintenance cycle (dead names,
 * packs, compaction, a large only copy, a body kept hot). A take the account
 * cannot fit in one pass is retried after a sweep, the same final outcome as
 * one unbounded pass, so the two can be compared; its refusals, passes and
 * bytes are counted.
 *
 *   node scripts/bench-latency.mjs [root] [--against REF] [--runs N]
 *       [--ops N] [--records N] [--takes N]
 *
 * `root` is a checkout's root (this tree by default), so that the same
 * script measures a reference commit and the tree after a change. With
 * `--against`, both trees are measured in each run, the order alternated, so
 * that the machine's mood falls on both; each run repeats every arm. Prints
 * the raw values, their medians and ranges, the p50/p95/p99/max of each
 * timed operation, and the bytes each run scanned, moved and freed
 * (`figures()`), as JSON.
 */

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const given = process.argv[2];
const ROOT = resolve(given === undefined || given.startsWith('--') ? here : given);
/** @param {string} name @param {number} fallback */
const option = (name, fallback)=>{
    const at = process.argv.indexOf(name);
    return at < 0 ? fallback : Number(process.argv[at + 1]);
};
/** @param {string} name @returns {string | null} */
const optionText = name=>{
    const at = process.argv.indexOf(name);
    return at < 0 ? null : String(process.argv[at + 1]);
};

const AGAINST = optionText('--against');
const RUNS = Math.max(1, option('--runs', 7));
const OPS = option('--ops', 4000);
const RECORDS = option('--records', 120000);
const TAKES = option('--takes', 100);

/**
 * The value `at` of the way up sorted `values`, nearest rank: the least one
 * at least `at` of them are at or below.
 *
 * @param {number[]} values @param {number} at
 */
const quantile = (values, at)=>{
    const sorted = [...values].sort((a, b)=>a - b);
    return sorted[Math.max(0, Math.ceil(at * sorted.length) - 1)];
};

/**
 * @param {number[]} values
 * @returns {{ n: number, p50: number, p95: number, p99: number, max: number }}
 */
const stats = values=>values.length === 0 ? { n: 0, p50: 0, p95: 0, p99: 0, max: 0 }
    : { n: values.length, p50: quantile(values, 0.5), p95: quantile(values, 0.95),
        p99: quantile(values, 0.99), max: values.reduce((most, ns)=>Math.max(most, ns), 0) };

/**
 * The median of the values and the least and most of them, as a measurement
 * of a run's own numbers (a count, a total) rather than of its operations.
 *
 * @param {number[]} values
 */
const summary = values=>values.length === 0 ? { median: 0, min: 0, max: 0, raw: [] }
    : { median: quantile(values, 0.5), min: Math.min(...values), max: Math.max(...values),
        raw: values };

/**
 * @template T
 * @param {() => T} body @param {number[]} into
 * @returns {T}
 */
const timed = (body, into)=>{
    const started = performance.now();
    const answer = body();
    into.push((performance.now() - started) * 1e6);
    return answer;
};

// A reference from before 1.2 hands its segments over apart from the memory
// (`segmentBuffers`, `announce`); the tree now has neither.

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

/**
 * A tree: its library and its in-memory disk.
 *
 * @param {string} root @param {string} label
 */
const openTree = async(root, label)=>{
    const lib = await import(pathToFileURL(resolve(root, 'src/index.js')).href);
    const { memoryDisk } = await import(pathToFileURL(resolve(root, 'src/disk.fixture.js')).href);
    return { root, label, lib, memoryDisk };
};

/** @typedef {Awaited<ReturnType<typeof openTree>>} Tree */

/**
 * The mixed load: a cache of 24 MiB held whole, written over while a guest
 * takes memory the account has not got (2 MiB, one pass makes it) and the
 * sweeps cool what is idle. A take that is refused is counted, not retried:
 * the point of the arm is the tail of the operations the host makes.
 *
 * @param {Tree} tree
 */
const mixed = async tree=>{
    const { lib } = tree;
    const CACHE = 24 << 20;
    const BODY = 64 << 10;
    const CHUNK = 2 << 20;
    // The clock moves every this many rounds, so that bodies go idle and the
    // sweeps cool them now and then, not at every round.
    const COOL_EVERY = 200;
    const account = lib.createAccountMemory({ limit: CACHE + (512 << 10),
        kinds: { cache: CACHE, guest: Infinity, control: Infinity } });
    let clock = 0;
    /** @type {any} */
    let reader = null;
    const keeper = await lib.openKeeper({ account, segmentBytes: 1 << 20, packBytes: 4 << 20,
        disk: tree.memoryDisk(), coldAfterMs: 50, goneAfterMs: 1e9, abandonAfterMs: 1e9,
        now: ()=>clock, announce: (/** @type {any} */ message)=>reader?.adopt(message) });
    reader = lib.createReader({ shared: keeper.shared, segments: keeper.segmentBuffers?.(),
        keeper: directCalls(keeper) });
    const guest = lib.openAccount(account, { room: (/** @type {number} */ bytes)=>keeper.makeRoom(bytes) });
    const body = new Uint8Array(BODY).fill(7);
    /** The names held, a hit read from them. @type {string[]} */
    const held = [];
    for (let n = 0; n * BODY < CACHE; n++)
    {
        held.push(`held/${n}`);
        if (!reader.put(`held/${n}`, body))
        {
            throw new Error(`bench: no room for held/${n}`);
        }
    }
    await keeper.ready();
    let written = 0;
    let refused = 0;
    let made = 0;
    /** @type {number[]} */
    const hits = [];
    /** @type {number[]} */
    const writes = [];
    /** @type {number[]} */
    const pressure = [];
    /** @type {number[]} */
    const raises = [];
    /** @type {number[]} */
    const sweeps = [];
    const first = keeper.figures();
    for (let round = 0; round < OPS; round++)
    {
        if (round % COOL_EVERY === 0)
        {
            clock += 100;
        }
        for (let n = 0; n < 4; n++)
        {
            const name = held[(round * 4 + n) % held.length];
            if (reader.look(name) === 'hot')
            {
                timed(()=>reader.with(name, (/** @type {Uint8Array} */ read)=>read[0] & 1), hits);
            }
        }
        timed(()=>reader.put(`written/${written++}`, body), writes);
        if (timed(()=>guest.take(CHUNK, 'guest'), pressure))
        {
            made++;
            guest.give(CHUNK, 'guest');
        }
        else
        {
            refused++;
        }
        for (const name of held)
        {
            if (reader.look(name) === 'cold')
            {
                timed(()=>reader.with(name, (/** @type {Uint8Array} */ read)=>read[0] & 1, { wait: true }), raises);
                break;
            }
        }
        timed(()=>keeper.sweep(), sweeps);
        // A pack the sweep filled is replaced by the next, opened ahead: the
        // event loop turns now and then, as a host's does, so the next sweep
        // has a pack to write to.
        if (round % COOL_EVERY === COOL_EVERY - 1)
        {
            await keeper.ready();
        }
    }
    const last = keeper.figures();
    keeper.close();
    /** The counts a figures answer has had since the first, absent ones as none. @param {string} name */
    const grew = name=>(last[name] ?? 0) - (first[name] ?? 0);
    return {
        ops: { hit: stats(hits), write: stats(writes), pressure: stats(pressure),
            raise: stats(raises), sweep: stats(sweeps) },
        pressure: { made, refused },
        bytes: { written: grew('writtenBytes'), compacted: grew('compactedBytes'),
            dead: grew('deadDiskBytes'), freed: grew('roomFreedBytes'),
            scanned: grew('sweepRecords') },
        counts: { cooled: grew('cooled'), gone: grew('gone'), roomMade: grew('roomMade'),
            roomRefused: grew('roomRefused') },
    };
};

/**
 * Urgent pressure alone, the cache filled again before each take. A guest
 * asks 16 MiB, more than one `makeRoom` pass gives back: its take is
 * retried after a sweep until it fits, as a host must, and the time to that
 * one success, its passes, refusals, bytes freed and records looked at are
 * kept. A 2 MiB take from the full cache, which one pass makes in both the
 * bounded and the unbounded tree, is the same outcome at the same cost, for
 * a comparison that does not weigh a refusal against a success. Filling the
 * cache between takes is not timed.
 *
 * @param {Tree} tree @param {number} count
 */
const pressure = async(tree, count)=>{
    const { lib } = tree;
    const CACHE = 24 << 20;
    const BODY = 64 << 10;
    const CHUNK = 16 << 20;
    const SMALL = 2 << 20;
    // Enough passes for the chunk at 4 MiB a pass, and then some: a pass that
    // makes nothing is a result, not a loop.
    const PASSES = 32;
    const account = lib.createAccountMemory({ limit: CACHE + (512 << 10),
        kinds: { cache: CACHE, guest: Infinity, control: Infinity } });
    /** @type {any} */
    let reader;
    const keeper = await lib.openKeeper({ account, segmentBytes: 1 << 20, disk: null,
        coldAfterMs: 1e9, goneAfterMs: 1e9, now: ()=>0,
        announce: (/** @type {any} */ message)=>reader?.adopt(message) });
    reader = lib.createReader({ shared: keeper.shared, segments: keeper.segmentBuffers?.(),
        keeper: directCalls(keeper) });
    /** @type {number[]} */
    const rooms = [];
    const guest = lib.openAccount(account, { room: (/** @type {number} */ bytes)=>{
        const started = performance.now();
        const answer = keeper.makeRoom(bytes);
        rooms.push((performance.now() - started) * 1e6);
        return answer;
    } });
    const body = new Uint8Array(BODY).fill(3);
    let written = 0;
    /** Fills the cache to its ceiling, bodies the takes gave back made again. */
    const fill = ()=>{
        for (let placed = keeper.figures().placedBytes; CACHE - placed >= BODY; placed += BODY)
        {
            reader.put(`pressure/${written++}`, body);
        }
        // The bodies a take made room from are gone; their records go back
        // to other names, so the index stays the names the cache holds.
        keeper.sweep();
    };
    /** @type {number[]} */
    const small = [];
    /** @type {number[]} */
    const attempt = [];
    /** @type {number[]} */
    const sweep = [];
    /** @type {number[]} */
    const end = [];
    /** @type {number[]} */
    const attempts = [];
    /** @type {number[]} */
    const passes = [];
    let made = 0;
    let refusals = 0;
    const first = keeper.figures();
    for (let n = 0; n < count; n++)
    {
        fill();
        if (timed(()=>guest.take(SMALL, 'guest'), small))
        {
            guest.give(SMALL, 'guest');
        }
        else
        {
            refusals++;
        }
        fill();
        const started = performance.now();
        let fits = false;
        let tried = 0;
        let swept = 0;
        while (!fits && swept < PASSES)
        {
            tried++;
            fits = timed(()=>guest.take(CHUNK, 'guest'), attempt);
            if (!fits)
            {
                refusals++;
                swept++;
                timed(()=>keeper.sweep(), sweep);
            }
        }
        end.push((performance.now() - started) * 1e6);
        attempts.push(tried);
        passes.push(swept);
        if (fits)
        {
            made++;
            guest.give(CHUNK, 'guest');
        }
    }
    const last = keeper.figures();
    keeper.close();
    /** The counts a figures answer has had since the first, absent ones as none. @param {string} name */
    const grew = name=>(last[name] ?? 0) - (first[name] ?? 0);
    return {
        small: stats(small), attempt: stats(attempt), room: stats(rooms), sweep: stats(sweep),
        end: stats(end), attempts: summary(attempts), passes: summary(passes),
        success: made, count, refusals,
        bytes: { freed: grew('roomFreedBytes'), scanned: grew('sweepRecords'),
            written: grew('writtenBytes'), compacted: grew('compactedBytes') },
        counts: { roomAsked: grew('roomAsked'), roomMade: grew('roomMade'),
            roomRefused: grew('roomRefused') },
    };
};

/**
 * A full maintenance cycle over a cache with a disk: small bodies cooled,
 * then most of them dropped (their packs mostly dead), two large only copies
 * written by parts, one body kept hot, then sweeps until the packs are
 * compacted, the dead names packed and every changed pack flushed. The
 * sweeps are timed one by one; a save and a close are timed apart; a cold
 * only copy is raised and timed. This is the work a sweep may still do past
 * its bound of 16 Ki looked at and 4 MiB cooled, and what a host should
 * expect it to cost.
 *
 * @param {Tree} tree
 */
const maintenance = async tree=>{
    const { lib } = tree;
    const SMALL = 2 << 10;
    const SMALLS = 10000;
    const LARGE = 8 << 20;
    const LARGES = 2;
    const PINNED = 8 << 20;
    const BUDGET = 64 << 20;
    let clock = 0;
    /** @type {any} */
    let reader = null;
    const keeper = await lib.openKeeper({ budget: BUDGET, segmentBytes: 8 << 20, packBytes: 4 << 20,
        disk: tree.memoryDisk(), coldAfterMs: 50, goneAfterMs: 1e9, abandonAfterMs: 1e9,
        releaseAfterMs: 1e9, now: ()=>clock,
        announce: (/** @type {any} */ message)=>reader?.adopt(message) });
    reader = lib.createReader({ shared: keeper.shared, segments: keeper.segmentBuffers?.(),
        keeper: directCalls(keeper) });
    await keeper.ready();
    const small = new Uint8Array(SMALL).fill(1);
    /** A name long enough that the dead ones reach the pack's threshold. @param {number} n */
    const smallName = n=>`small/frame/${String(n).padStart(5, '0')}/${'x'.repeat(16)}`;
    for (let n = 0; n < SMALLS; n++)
    {
        if (!reader.put(smallName(n), small))
        {
            throw new Error(`bench: no room for ${smallName(n)}`);
        }
    }
    const large = new Uint8Array(LARGE).fill(2);
    for (let n = 0; n < LARGES; n++)
    {
        if (!reader.put(`large/${n}`, large, lib.reserveFlags({ onlyCopy: true })))
        {
            throw new Error(`bench: no room for large/${n}`);
        }
    }
    const pinned = new Uint8Array(PINNED).fill(3);
    if (!reader.put('pinned', pinned, lib.reserveFlags({ idle: 'stay' })))
    {
        throw new Error('bench: no room for pinned');
    }
    // Cool what may go: the small bodies to the disk, the large copies by a
    // 4 MiB part a sweep. The body kept hot stays, as its contract says.
    const first = keeper.figures();
    /** @type {number[]} */
    const cooling = [];
    for (let n = 0; n < 12; n++)
    {
        clock += 100;
        timed(()=>keeper.sweep(), cooling);
        // The next pack is opened ahead; let it be ready before the next
        // sweep, as a host that yields between sweeps does.
        await keeper.ready();
    }
    // Most names gone once their packs hold them: the packs are mostly dead
    // and compaction has work; the name list is mostly dead too. Every tenth
    // stays.
    for (let n = 0; n < SMALLS; n++)
    {
        if (n % 10 !== 0)
        {
            keeper.drop(smallName(n));
        }
    }
    const dropped = keeper.figures();
    /** @type {number[]} */
    const sweeps = [];
    for (let n = 0; n < 24; n++)
    {
        clock += 100;
        timed(()=>keeper.sweep(), sweeps);
        await keeper.ready();
    }
    // A save releases the packs left with no references, which is where the
    // moved bodies' old files go, and clears what the index owes: only then
    // may a sweep forget the dead names and pack the names held.
    /** @type {number[]} */
    const saves = [];
    timed(()=>keeper.save(), saves);
    /** @type {number[]} */
    const packing = [];
    for (let n = 0; n < 4; n++)
    {
        clock += 100;
        timed(()=>keeper.sweep(), packing);
        await keeper.ready();
    }
    /** @type {number[]} */
    const raises = [];
    const raised = timed(()=>reader.with('large/0',
        (/** @type {Uint8Array} */ body)=>body[0] + body[LARGE - 1], { wait: true }), raises);
    if (raised !== 4)
    {
        throw new Error(`bench: the cold only copy came back ${String(raised)}`);
    }
    const final = keeper.figures();
    /** @type {number[]} */
    const closes = [];
    timed(()=>keeper.close(), closes);
    const held = reader.look('pinned');
    if (held !== 'hot')
    {
        throw new Error(`bench: the kept body is ${String(held)}`);
    }
    /** @param {any} a @param {any} b @param {string} name */
    const grew = (a, b, name)=>(b[name] ?? 0) - (a[name] ?? 0);
    return {
        cooling: stats(cooling), sweep: stats(sweeps), packing: stats(packing),
        save: stats(saves), close: stats(closes), raise: stats(raises),
        bytes: {
            written: grew(first, final, 'writtenBytes'),
            compacted: grew(dropped, final, 'compactedBytes'),
            dead: grew(dropped, final, 'deadDiskBytes'),
            freed: grew(dropped, final, 'roomFreedBytes'),
            scanned: grew(first, final, 'sweepRecords'),
        },
        counts: {
            namesPacked: grew(first, final, 'namesPacked'),
            packsRemoved: grew(first, final, 'packsRemoved'),
            cooled: grew(first, final, 'cooled'),
            gone: grew(dropped, final, 'gone'),
            diskBytes: final.diskBytes,
            liveDiskBytes: final.liveDiskBytes,
        },
        pinned: held,
        saved: saves.length === 1,
    };
};

/**
 * A disk as the tree's in-memory one, refusing a write that would take the
 * files past `quota` bytes, as a full disk does.
 *
 * @param {Tree} tree @param {number} quota
 */
const quotaDisk = (tree, quota)=>{
    const inner = tree.memoryDisk();
    /** The bytes all its files hold now. */
    const used = ()=>[...inner.files.values()].reduce((sum, bytes)=>sum + bytes.length, 0);
    return {
        ...inner,
        async open(/** @type {string} */ name){
            const file = await inner.open(name);
            return {
                ...file,
                /** @param {Uint8Array} view @param {{ at: number }} options */
                write(view, { at }){
                    const growth = Math.max(0, at + view.length - file.getSize());
                    if (used() + growth > quota)
                    {
                        throw new Error('QuotaExceededError');
                    }
                    return file.write(view, { at });
                },
            };
        },
    };
};

/**
 * Disk pressure: a cache of recreatable bodies cooled to a disk smaller than
 * they are. Writes are refused once it is full, and the next sweep reclaims
 * the least recently used pack whole (no only copy stops it) and writes on;
 * recreatable cold bodies it drops are lost, as the contract allows. Sweeps
 * until the bodies are all cold or the quota cycles; the counts say what was
 * written, reclaimed and lost.
 *
 * @param {Tree} tree
 */
const diskPressure = async tree=>{
    const { lib } = tree;
    const BODY = 64 << 10;
    const BODIES = 128;
    const BUDGET = 16 << 20;
    const QUOTA = 2 << 20;
    let clock = 0;
    /** @type {any} */
    let reader = null;
    const disk = quotaDisk(tree, QUOTA);
    const keeper = await lib.openKeeper({ budget: BUDGET, segmentBytes: 1 << 20, packBytes: 4 << 20,
        disk, coldAfterMs: 50, goneAfterMs: 1e9, abandonAfterMs: 1e9,
        releaseAfterMs: 1e9, now: ()=>clock,
        announce: (/** @type {any} */ message)=>reader?.adopt(message) });
    reader = lib.createReader({ shared: keeper.shared, segments: keeper.segmentBuffers?.(),
        keeper: directCalls(keeper) });
    await keeper.ready();
    const body = new Uint8Array(BODY).fill(4);
    for (let n = 0; n < BODIES; n++)
    {
        if (!reader.put(`disk/${n}`, body))
        {
            throw new Error(`bench: no room for disk/${n}`);
        }
    }
    const first = keeper.figures();
    /** @type {number[]} */
    const sweeps = [];
    for (let n = 0; n < 24; n++)
    {
        clock += 100;
        timed(()=>keeper.sweep(), sweeps);
        await keeper.ready();
    }
    /** @type {number[]} */
    const saves = [];
    const saveWhole = timed(()=>keeper.save(), saves);
    const last = keeper.figures();
    keeper.close();
    // A save on a disk with no room cannot write the index; the next open
    // finds the packs no index names and lets them go, which is where the
    // room comes back. That open is measured too: it is the run after, not
    // this one, that reclaims.
    const reopened = await lib.openKeeper({ budget: BUDGET, segmentBytes: 1 << 20,
        packBytes: 4 << 20,
        disk, coldAfterMs: 50, goneAfterMs: 1e9, abandonAfterMs: 1e9,
        releaseAfterMs: 1e9, now: ()=>clock });
    const afterReopen = reopened.figures();
    reopened.close();
    /** The counts a figures answer has had since the first, absent ones as none. @param {string} name */
    const grew = name=>(last[name] ?? 0) - (first[name] ?? 0);
    return {
        sweep: stats(sweeps), save: stats(saves), saved: saveWhole,
        bytes: { written: grew('writtenBytes'), reclaimed: grew('reclaimedBytes'),
            lost: grew('lostOnDisk') },
        counts: { diskFailures: grew('diskFailures'), packsRemoved: grew('packsRemoved'),
            cooled: grew('cooled'), gone: grew('gone'),
            reopenedPacksRemoved: (afterReopen.packsRemoved ?? 0) - (last.packsRemoved ?? 0) },
    };
};

/**
 * A sweep alone over an index of `count` records: what the keeper's thread
 * holds per call, and how many records each call looked at.
 *
 * @param {Tree} tree @param {number} count
 */
const scan = async(tree, count)=>{
    const { lib } = tree;
    let clock = 0;
    /** @type {any} */
    let reader;
    const keeper = await lib.openKeeper({ budget: count * 512 + (64 << 20), segmentBytes: 16 << 20,
        disk: null, coldAfterMs: 1e9, goneAfterMs: 1e9, now: ()=>clock,
        announce: (/** @type {any} */ message)=>reader?.adopt(message) });
    reader = lib.createReader({ shared: keeper.shared, segments: keeper.segmentBuffers?.(),
        keeper: directCalls(keeper) });
    const body = new Uint8Array(16);
    for (let n = 0; n < count; n++)
    {
        if (!reader.put(`record/${n}`, body))
        {
            throw new Error(`bench: no room for record/${n}`);
        }
    }
    await keeper.ready();
    /** @type {number[]} */
    const times = [];
    /** @type {number[]} */
    const looked = [];
    for (let n = 0; n < 8; n++)
    {
        clock += 200;
        const before = keeper.figures();
        timed(()=>keeper.sweep(), times);
        const after = keeper.figures();
        looked.push(after.sweepRecords === undefined ? after.records
            : after.sweepRecords - before.sweepRecords);
    }
    keeper.close();
    return { records: count, sweep: stats(times), looked: summary(looked) };
};

/** @typedef {Awaited<ReturnType<typeof mixed>>} MixedRun */
/** @typedef {Awaited<ReturnType<typeof pressure>>} PressureRun */
/** @typedef {Awaited<ReturnType<typeof maintenance>>} MaintenanceRun */
/** @typedef {Awaited<ReturnType<typeof diskPressure>>} DiskPressureRun */
/** @typedef {Awaited<ReturnType<typeof scan>>} ScanRun */
/** @typedef {{ mixed: MixedRun, pressure: PressureRun, maintenance: MaintenanceRun,
 *     diskPressure: DiskPressureRun, scan: ScanRun }} ArmSet */

/**
 * The arms one run measures on one tree.
 *
 * @param {Tree} tree
 */
const arms = async tree=>({ mixed: await mixed(tree), pressure: await pressure(tree, TAKES),
    maintenance: await maintenance(tree), diskPressure: await diskPressure(tree),
    scan: await scan(tree, RECORDS) });

/**
 * The stats of every run's timed operations, laid over each other: n is the
 * sum, the extrema are the runs', the quantiles are the medians of them.
 *
 * @param {{ n: number, p50: number, p95: number, p99: number, max: number }[]} ones
 */
const mergeStats = ones=>{
    const live = ones.filter(one=>one.n > 0);
    if (live.length === 0)
    {
        return { n: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    }
    return { n: live.reduce((sum, one)=>sum + one.n, 0),
        p50: quantile(live.map(one=>one.p50), 0.5), p95: quantile(live.map(one=>one.p95), 0.5),
        p99: quantile(live.map(one=>one.p99), 0.5), max: Math.max(...live.map(one=>one.max)) };
};

/**
 * The numbers of every run, each its own total: the median and range of the
 * runs, not the sum of their medians.
 *
 * @param {number[]} ones
 */
const each = ones=>summary(ones);

/**
 * Each named number of every run, gathered by name.
 *
 * @param {Record<string, number>[]} ones
 */
const eachField = ones=>{
    /** @type {Record<string, ReturnType<typeof summary>>} */
    const out = {};
    for (const name of Object.keys(ones[0] ?? {}))
    {
        out[name] = each(ones.map(one=>Number((/** @type {Record<string, number>} */ (one))[name] ?? 0)));
    }
    return out;
};

/**
 * @param {Tree} tree @param {ArmSet[]} runs
 */
const reportOf = (tree, runs)=>({
    tree: tree.label, root: tree.root, runs: runs.length,
    mixed: {
        ops: {
            hit: mergeStats(runs.map(run=>run.mixed.ops.hit)),
            write: mergeStats(runs.map(run=>run.mixed.ops.write)),
            pressure: mergeStats(runs.map(run=>run.mixed.ops.pressure)),
            raise: mergeStats(runs.map(run=>run.mixed.ops.raise)),
            sweep: mergeStats(runs.map(run=>run.mixed.ops.sweep)),
        },
        pressure: { made: runs.reduce((sum, run)=>sum + run.mixed.pressure.made, 0),
            refused: runs.reduce((sum, run)=>sum + run.mixed.pressure.refused, 0) },
        perRun: {
            hit: each(runs.map(run=>run.mixed.ops.hit.p50)),
            write: each(runs.map(run=>run.mixed.ops.write.p50)),
            pressure: each(runs.map(run=>run.mixed.ops.pressure.p50)),
            raise: each(runs.map(run=>run.mixed.ops.raise.p50)),
            sweep: each(runs.map(run=>run.mixed.ops.sweep.p50)),
        },
        bytes: eachField(runs.map(run=>run.mixed.bytes)),
        counts: eachField(runs.map(run=>run.mixed.counts)),
    },
    pressure: {
        small: mergeStats(runs.map(run=>run.pressure.small)),
        attempt: mergeStats(runs.map(run=>run.pressure.attempt)),
        room: mergeStats(runs.map(run=>run.pressure.room)),
        sweep: mergeStats(runs.map(run=>run.pressure.sweep)),
        end: mergeStats(runs.map(run=>run.pressure.end)),
        attempts: each(runs.flatMap(run=>run.pressure.attempts.raw)),
        passes: each(runs.flatMap(run=>run.pressure.passes.raw)),
        success: runs.reduce((sum, run)=>sum + run.pressure.success, 0),
        takes: runs.reduce((sum, run)=>sum + run.pressure.count, 0),
        refusals: runs.reduce((sum, run)=>sum + run.pressure.refusals, 0),
        perRun: {
            small: each(runs.map(run=>run.pressure.small.p50)),
            attempt: each(runs.map(run=>run.pressure.attempt.p50)),
            room: each(runs.map(run=>run.pressure.room.p50)),
            sweep: each(runs.map(run=>run.pressure.sweep.p50)),
            end: each(runs.map(run=>run.pressure.end.p50)),
        },
        bytes: eachField(runs.map(run=>run.pressure.bytes)),
        counts: eachField(runs.map(run=>run.pressure.counts)),
    },
    maintenance: {
        cooling: mergeStats(runs.map(run=>run.maintenance.cooling)),
        sweep: mergeStats(runs.map(run=>run.maintenance.sweep)),
        packing: mergeStats(runs.map(run=>run.maintenance.packing)),
        save: mergeStats(runs.map(run=>run.maintenance.save)),
        close: mergeStats(runs.map(run=>run.maintenance.close)),
        raise: mergeStats(runs.map(run=>run.maintenance.raise)),
        bytes: eachField(runs.map(run=>run.maintenance.bytes)),
        counts: eachField(runs.map(run=>run.maintenance.counts)),
        pinnedHot: runs.every(run=>run.maintenance.pinned === 'hot'),
        perRun: {
            cooling: each(runs.map(run=>run.maintenance.cooling.p50)),
            sweep: each(runs.map(run=>run.maintenance.sweep.p50)),
            packing: each(runs.map(run=>run.maintenance.packing.p50)),
            save: each(runs.map(run=>run.maintenance.save.p50)),
            close: each(runs.map(run=>run.maintenance.close.p50)),
            raise: each(runs.map(run=>run.maintenance.raise.p50)),
        },
    },
    diskPressure: {
        sweep: mergeStats(runs.map(run=>run.diskPressure.sweep)),
        save: mergeStats(runs.map(run=>run.diskPressure.save)),
        saved: runs.every(run=>run.diskPressure.saved),
        bytes: eachField(runs.map(run=>run.diskPressure.bytes)),
        counts: eachField(runs.map(run=>run.diskPressure.counts)),
        perRun: { sweep: each(runs.map(run=>run.diskPressure.sweep.p50)),
            save: each(runs.map(run=>run.diskPressure.save.p50)) },
    },
    scan: {
        records: runs[0]?.scan.records ?? 0,
        sweep: mergeStats(runs.map(run=>run.scan.sweep)),
        looked: each(runs.flatMap(run=>run.scan.looked.raw)),
        perRun: { sweep: each(runs.map(run=>run.scan.sweep.p50)) },
    },
});

const head = await openTree(ROOT, 'head');
const reference = AGAINST === null ? null : await openTree(resolve(AGAINST), 'reference');
/** @type {Map<string, ArmSet[]>} */
const collected = new Map();
collected.set(head.label, []);
if (reference !== null)
{
    collected.set(reference.label, []);
}
for (let run = 0; run < RUNS; run++)
{
    const order = reference === null ? [head]
        : run % 2 === 0 ? [head, reference] : [reference, head];
    for (const tree of order)
    {
        collected.get(tree.label)?.push(await arms(tree));
    }
}

/** @type {any} */
const report = { root: head.root, against: reference?.root ?? null, node: process.version,
    runs: RUNS, ops: OPS, records: RECORDS, takes: TAKES, measured: {} };
for (const tree of reference === null ? [head] : [head, reference])
{
    report.measured[tree.label] = reportOf(tree, collected.get(tree.label) ?? []);
}
console.log(JSON.stringify(report, null, 2));
