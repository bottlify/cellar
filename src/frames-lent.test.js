/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Frames on bodies of the cache: a source that names where a frame's bytes lie in a
 * body (`FrameSource.body`) has the frame mapped onto the body's page, no page of its
 * own and no copy, the body held while any frame of the space maps it and let go of
 * once quiet after the last one goes; a write is the program's own copy (`own`), the
 * body never written; a clean frame charges nothing.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { serveWhileWaiting } from './bell.js';
import { FRAME_BYTES as F, placeOf } from './frame-table.js';
import { FIRST_PAGE, NULL_FRAME, SLOTS, closeTable, keeperFile, layoutOf, memoryFor,
    readByte, writeByte } from './frames.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { openKeeper } from './keeper.js';
import { NoRoom, createReader } from './reader.js';
import { openPages, pageArena } from './pages.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet } from './quiet.js';
import { LockHeld, openIdentities } from './identity.js';
import { endingAfter } from './frames-stop.fixture.js';
import { reserveFlags } from './shared.js';

const ONLY_COPY = reserveFlags({ onlyCopy: true });

/** A file's byte `at`. @param {number} at */
const fileByte = at=>(at * 7 + (at >>> 16) * 31 + 3) & 255;

/**
 * One memory: an account of `ram` pages, a keeper whose bodies lie in its pages
 * (`pageArena`), and `spaces` spaces of `frames` frames whose state and table lie in
 * pages each took, every space given a reader of the keeper as its cache.
 *
 * @param {{ frames?: number, ram?: number, spaces?: number, most?: number,
 *     budget?: number }} [options]
 */
const lentRun = async({ frames = 16, ram = 64, spaces = 1, most = Infinity,
    budget = 2 << 20 } = {})=>{
    const memory = memoryFor(frames, ram);
    const { identitiesAt, quietAt } = layoutOf(frames, ram);
    const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 });
    const me = identities.join();
    const pages = openPages({ memory, at: 0, first: FIRST_PAGE, count: ram, identity: me });
    const keeper = await openKeeper({ budget, segmentBytes: 1 << 20, disk: memoryDisk(),
        memory: pageArena(memory, pages) });
    await keeper.ready();
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity: me });
    const metaBytes = Math.ceil(frames * 4 / 64) * 64 + framesBytes({ count: frames,
        pageCount: ram });
    const metaPages = Math.ceil(metaBytes / F);
    /** @type {{ table: Uint32Array, at: number, space: import('./frames.js').Frames,
     *     read: (address: number) => number,
     *     write: (address: number, value: number) => void }[]} */
    const opened = [];
    for (let n = 0; n < spaces; n++)
    {
        const run = /** @type {{ page: number }} */ (pages.takeRun(metaPages));
        pages.placed(run.page, metaPages);
        const table = new Uint32Array(memory.buffer, run.page * F, frames);
        const at = run.page * F + Math.ceil(frames * 4 / 64) * 64;
        const space = openFrames({ memory, table, at, nullFrame: NULL_FRAME, pages, quiet,
            most, pageFile: keeperFile(keeper), cache: reader, prefix: `p${n}/` });
        closeTable(table);
        opened.push({ table, at, space,
            /** @param {number} address */
            read: address=>readByte(memory, table, space, address),
            /** @param {number} address @param {number} value */
            write: (address, value)=>writeByte(memory, table, space, address, value) });
    }
    /** The file put as body `name`, `length` bytes. @param {string} name @param {number} length */
    const putFile = (name, length)=>{
        const bytes = new Uint8Array(length);
        for (let at = 0; at < length; at++)
        {
            bytes[at] = fileByte(at);
        }
        assert.equal(reader.put(name, bytes, ONLY_COPY), true);
    };
    /** Where body `name` lies in the memory, looked at with no hold left. @param {string} name */
    const bodyAt = name=>{
        const lent = /** @type {{ hold: number, at: number }} */ (reader.lend(name));
        reader.unlend(lent.hold);
        return lent.at;
    };
    /**
     * The file `name` as a source whose frames from `first` are its bytes from 0: lent
     * where they can be, its fills counted.
     *
     * @param {string} name @param {number} first @param {(frame: number) => boolean} [writable]
     */
    const fileOf = (name, first, writable = ()=>false)=>{
        const counts = { fills: 0 };
        /** @type {import('./frames.js').FrameSource} */
        const source = {
            fill: (frame, bytes)=>{
                counts.fills++;
                return reader.with(name, body=>{
                    bytes.set(body.subarray((frame - first) * F, (frame - first + 1) * F));
                    return true;
                }, { wait: true }) === true;
            },
            writable,
            body: frame=>({ name, offset: (frame - first) * F }),
        };
        return { source, counts };
    };
    /**
     * Space `n` opened again on a thread of its own, given `cache` or none.
     *
     * @param {number} n @param {import('./frames.js').Cache | null} cache
     * @param {import('./frames.js').PageFile} [pageFile]
     */
    const reopen = (n, cache, pageFile = keeperFile(keeper))=>{
        const identity = identities.join();
        const { table, at } = opened[n];
        const space = openFrames({ memory, table, at, nullFrame: NULL_FRAME,
            pages: openPages({ memory, at: 0, first: FIRST_PAGE, count: ram, identity }),
            quiet: openQuiet({ memory, at: quietAt, slots: SLOTS, identity }),
            pageFile, cache, prefix: `p${n}/` });
        return { table, space,
            /** @param {number} address */
            read: (/** @type {number} */ address)=>readByte(memory, table, space, address) };
    };
    return { memory, pages, keeper, reader, quiet, spaces: opened, putFile, bodyAt, fileOf,
        reopen, identities, committed: ()=>pages.figures().committed,
        /** A thread's slot of quiet, its own identity's. */
        slot: ()=>{
            const one = openQuiet({ memory, at: quietAt, slots: SLOTS,
                identity: identities.join() });
            const own = one.join();
            return { enter: ()=>one.enter(own), leave: ()=>one.leave(own) };
        } };
};

test('a frame of a body is mapped where the body lies: a read lends one frame, its entry in'
    + ' the body, nothing filled, no page taken, nothing charged', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', 2 * F);
    const at = r.bodyAt('file');
    const { source, counts } = r.fileOf('file', 2);
    assert.equal(s.space.source(2 * F, 2 * F, source), 'ok');
    const free = r.pages.free();
    assert.equal(s.read(2 * F + 5), fileByte(5));
    assert.equal(placeOf(s.table, 2 * F), at, 'the entry leads into the body');
    assert.equal(counts.fills, 0, 'no copy');
    assert.equal(r.pages.free(), free, 'no page of its own');
    assert.equal(s.space.figures().lentNow, 1, 'one frame lent');
    assert.equal(placeOf(s.table, 3 * F), -1, 'the frame not touched is not');
    assert.equal(r.committed(), 0, 'a clean frame charges nothing');
    assert.equal(s.read(3 * F + F - 1), fileByte(2 * F - 1));
    assert.equal(placeOf(s.table, 3 * F), at + F);
    assert.equal(s.space.figures().lentNow, 2);
    assert.equal(r.keeper.coolNow('file'), false, 'held: the keeper does not cool it');
});

test('a cold body is brought back by the frame that needs it: only the block it lies in',
    async()=>{
        const r = await lentRun();
        const [s] = r.spaces;
        // The file as blocks of one frame each, all cold.
        for (let block = 0; block < 4; block++)
        {
            r.putFile(`blocks/${block}`, F);
            assert.equal(r.keeper.coolNow(`blocks/${block}`), true);
        }
        const raised = r.keeper.figures().raised;
        let fills = 0;
        /** @type {import('./frames.js').FrameSource} */
        const source = {
            fill: ()=>{
                fills++;
                return false;
            },
            writable: ()=>false,
            body: frame=>({ name: `blocks/${frame}`, offset: 0 }),
        };
        assert.equal(s.space.source(0, 4 * F, source), 'ok');
        assert.equal(s.read(F + 9), fileByte(9));
        assert.equal(r.keeper.figures().raised - raised, 1, 'one block read back');
        assert.equal(fills, 0);
        assert.deepEqual([0, 1, 2, 3].map(block=>r.reader.look(`blocks/${block}`)),
            ['cold', 'hot', 'cold', 'cold']);
    });

test('own makes a lent frame the program\'s copy: the next access fills a page of its own,'
    + ' charged, and the body is never written', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', 2 * F);
    const at = r.bodyAt('file');
    const { source, counts } = r.fileOf('file', 0);
    assert.equal(s.space.source(0, 2 * F, source), 'ok');
    assert.equal(s.read(7), fileByte(7));
    assert.equal(s.space.own(0, F), 1);
    assert.equal(s.space.figures().copiedOnWrite, 1);
    assert.equal(r.committed(), 1, 'its own: charged');
    s.write(7, 200);
    assert.equal(counts.fills, 1, 'one frame copied');
    assert.notEqual(placeOf(s.table, 0), at, 'a page of its own');
    assert.equal(s.read(7), 200);
    assert.equal(r.reader.with('file', body=>body[7]), fileByte(7), 'the body unchanged');
    assert.equal(s.space.figures().lentNow, 0);
    // A frame the program may write is never lent: filled as its own.
    const writable = r.fileOf('file', 4, frame=>frame === 4);
    assert.equal(s.space.source(4 * F, 2 * F, writable.source), 'ok');
    assert.equal(s.read(4 * F), fileByte(0));
    assert.equal(writable.counts.fills, 1);
    assert.equal(s.read(5 * F), fileByte(F));
    assert.equal(writable.counts.fills, 1, 'the clean one lent');
    assert.equal(r.committed(), 2);
});

test('the body is let go of once the last frame on it goes and no thread holds a delta that'
    + ' led to it; until then the keeper keeps it whatever the pressure', async()=>{
    const r = await lentRun({ budget: 1 << 20 });
    const [s] = r.spaces;
    r.putFile('file', 2 * F);
    const { source } = r.fileOf('file', 0);
    // Mapped twice in one space: the body's record held once for both.
    assert.equal(s.space.source(0, 2 * F, source), 'ok');
    assert.equal(s.space.source(4 * F, 2 * F, r.fileOf('file', 4).source), 'ok');
    assert.equal(s.read(0), fileByte(0));
    assert.equal(s.read(4 * F + 1), fileByte(1));
    assert.equal(placeOf(s.table, 0), placeOf(s.table, 4 * F), 'one page for both');
    assert.equal(r.keeper.figures().entered, 1);
    // Pressure: bodies past the budget; the held one stays.
    for (let n = 0; n < 24; n++)
    {
        r.reader.put(`other/${n}`, new Uint8Array(F), ONLY_COPY);
    }
    assert.ok(r.keeper.figures().cooled > 0, 'others cooled for room');
    assert.equal(r.reader.look('file'), 'hot', 'kept under pressure');
    assert.equal(s.read(1), fileByte(1));
    const slot = r.quiet.join();
    r.quiet.enter(slot);
    assert.equal(s.space.unmap(0, 2 * F), true);
    assert.equal(r.keeper.figures().entered, 1, 'the other mapping still holds it');
    assert.equal(s.space.unmap(4 * F, 2 * F), true);
    s.space.settle();
    assert.equal(r.keeper.figures().entered, 1, 'a thread inside may hold a delta to it');
    assert.equal(s.space.figures().leaving, 1);
    r.quiet.leave(slot);
    s.space.settle();
    assert.equal(r.keeper.figures().entered, 0, 'let go of once quiet');
    assert.equal(r.keeper.coolNow('file'), true, 'the keeper may cool it now');
});

test('two spaces mapping one body read one copy of it; each holds it until it lets go',
    async()=>{
        const r = await lentRun({ spaces: 2 });
        const [a, b] = r.spaces;
        r.putFile('file', 2 * F);
        assert.equal(a.space.source(0, 2 * F, r.fileOf('file', 0).source), 'ok');
        assert.equal(b.space.source(8 * F, 2 * F, r.fileOf('file', 8).source), 'ok');
        const free = r.pages.free();
        assert.equal(a.read(F + 3), fileByte(F + 3));
        assert.equal(b.read(9 * F + 3), fileByte(F + 3));
        assert.equal(placeOf(a.table, F), placeOf(b.table, 9 * F), 'the same bytes');
        assert.equal(r.pages.free(), free, 'no page taken by either');
        assert.equal(r.keeper.figures().entered, 1, 'one record entered');
        assert.equal(a.space.close({ end: true }), true);
        assert.equal(r.keeper.figures().entered, 1, 'the other space still holds it');
        assert.equal(b.read(9 * F + 4), fileByte(F + 4));
        assert.equal(b.space.discard(8 * F, 2 * F), 1);
        b.space.settle();
        assert.equal(r.keeper.figures().entered, 0);
        assert.equal(b.read(8 * F + 2), fileByte(2), 'lent again on the next access');
    });

test('a body that does not hold a frame whole at a page is filled: its tail, a body not'
    + ' aligned', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', F + 100);
    const { source, counts } = r.fileOf('file', 0);
    assert.equal(s.space.source(0, 2 * F, source), 'ok');
    assert.equal(s.read(F + 99), fileByte(F + 99));
    assert.equal(counts.fills, 1, 'the tail copied');
    assert.equal(s.read(0), fileByte(0));
    assert.equal(counts.fills, 1, 'the whole frame lent');
    // A frame at no page's start of the body.
    /** @type {import('./frames.js').FrameSource} */
    const shifted = { ...source, body: frame=>({ name: 'file', offset: (frame - 4) * F + 512 }),
        fill: (frame, bytes)=>{
            counts.fills++;
            bytes.fill(1);
            return true;
        } };
    assert.equal(s.space.source(4 * F, F, shifted), 'ok');
    assert.equal(s.read(4 * F), 1);
    assert.equal(counts.fills, 2);
    assert.equal(r.keeper.figures().entered, 1, 'only the lent frame holds');
});

test('the gate: a seeded program of reads, writes, owns, discards, evictions and remaps over a'
    + ' file reads the same on frames lent as on frames filled, and leaves the body as it was',
async()=>{
    for (const seed of [3, 17, 101])
    {
        const r = await lentRun({ spaces: 2 });
        const [lent, filled] = r.spaces;
        const length = 4 * F;
        r.putFile('file', length);
        const { source } = r.fileOf('file', 0);
        const fillOnly = { fill: source.fill, writable: source.writable };
        let state = seed;
        const next = (/** @type {number} */ n)=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        for (const s of [lent, filled])
        {
            assert.equal(s.space.source(0, length, s === lent ? source : fillOnly), 'ok');
        }
        for (let op = 0; op < 400; op++)
        {
            const kind = next(10);
            const address = next(length);
            const frame = Math.floor(address / F);
            const value = next(256);
            const answers = [lent, filled].map(s=>{
                if (kind < 5)
                {
                    return s.read(address);
                }
                if (kind < 7)
                {
                    // A program writes a page of a mapped file only once it made it its own.
                    s.space.own(frame * F, F);
                    s.write(address, value);
                    return value;
                }
                if (kind === 7)
                {
                    return s.space.discard(frame * F, F) >= 0;
                }
                if (kind === 8)
                {
                    return s.space.evictNow(frame * F, F) >= 0;
                }
                assert.equal(s.space.unmap(frame * F, F), true);
                assert.equal(s.space.source(frame * F, F, s === lent ? source : fillOnly), 'ok');
                return true;
            });
            assert.equal(answers[0], answers[1], `seed ${seed}, op ${op} (${kind} at ${address})`);
        }
        assert.ok(lent.space.figures().lent > 0 && filled.space.figures().lent === 0);
        for (const s of [lent, filled])
        {
            assert.equal(s.space.unmap(0, length), true);
            s.space.settle();
        }
        assert.equal(r.keeper.figures().entered, 0, 'every hold let go of');
        assert.equal(r.reader.with('file', body=>body.every((byte, at)=>byte === fileByte(at))),
            true, 'the body unchanged');
    }
});

test('a reader over another memory is no cache of the space: its body\'s place means nothing'
    + ' here, so the frame is filled', async()=>{
    const r = await lentRun();
    const other = await lentRun();
    const [s] = r.spaces;
    other.putFile('file', 2 * F);
    r.putFile('file', 2 * F);
    // The same place in both memories: only the memory tells them apart.
    assert.equal(other.bodyAt('file'), r.bodyAt('file'));
    const elsewhere = new Uint8Array(other.memory.buffer);
    elsewhere.fill(9, other.bodyAt('file'), other.bodyAt('file') + 2 * F);
    const space = openFrames({ memory: r.memory, table: s.table, at: s.at, nullFrame: NULL_FRAME,
        pages: r.pages, quiet: r.quiet, pageFile: keeperFile(r.keeper), cache: other.reader,
        prefix: 'p0/' });
    const { counts } = r.fileOf('file', 0);
    /** @type {import('./frames.js').FrameSource} */
    const source = { ...r.fileOf('file', 0).source,
        fill: (frame, bytes)=>{
            counts.fills++;
            bytes.set(new Uint8Array(r.memory.buffer, r.bodyAt('file') + frame * F, F));
            return true;
        } };
    assert.equal(space.source(0, 2 * F, source), 'ok');
    assert.equal(readByte(r.memory, s.table, space, 7), fileByte(7));
    assert.equal(counts.fills, 1, 'filled, not lent');
    assert.equal(space.figures().lentNow, 0);
    assert.equal(other.keeper.figures().entered, 0, 'the other reader\'s hold let go of');
});

test('releaseAll lets go of the pins on lent frames, two of them on one page among them, and the'
    + ' space then ends', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', 2 * F);
    assert.equal(s.space.source(0, 2 * F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.space.source(4 * F, F, r.fileOf('file', 4).source), 'ok');
    assert.equal(s.space.map(8 * F, F), 'ok');
    for (const at of [0, F, 4 * F, 8 * F])
    {
        assert.equal(s.space.pin(at, F), 'ok');
    }
    assert.equal(placeOf(s.table, 0), placeOf(s.table, 4 * F), 'two frames on one page');
    assert.equal(s.space.figures().lentNow, 3);
    assert.equal(s.space.releaseAll(), 4);
    assert.equal(s.space.figures().pinsNow, 0);
    assert.equal(s.space.close({ end: true }), true);
    assert.equal(r.keeper.figures().entered, 0);
});

test('a lent frame let go of on an opening given no cache waits for one to leave the body, and'
    + ' is no room on its way: a map with none to have fails once the keeper said it gives none',
async()=>{
    const r = await lentRun({ frames: 64, ram: 48 });
    const [s] = r.spaces;
    r.putFile('file', F);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(3), fileByte(3));
    // The RAM taken whole by frames pinned: nothing to put out.
    let at = 8 * F;
    while (r.pages.free() > 0)
    {
        assert.equal(s.space.map(at, F), 'ok');
        assert.equal(s.space.pin(at, F), 'ok');
        at += F;
    }
    const bare = r.reopen(0, null);
    assert.equal(bare.space.unmap(0, F), true);
    assert.deepEqual([bare.space.figures().giving, bare.space.figures().leaving], [0, 1],
        'a body\'s leave is no page given back');
    // The keeper's word says its segment may give; asked, the body entered gives none.
    assert.equal(bare.space.map(at, F), 'later');
    r.keeper.sweep();
    assert.equal(r.pages.spare(), 0, 'the keeper said it gave less');
    assert.equal(bare.space.map(at, F), 'failed');
    assert.equal(r.keeper.figures().entered, 1, 'left to an opening with the cache');
    s.space.settle();
    assert.equal(r.keeper.figures().entered, 0);
});

test('evictNow counts a lent eviction and discard counts an explicit discard', async()=>{
    const r = await lentRun();
    const [{ space }] = r.spaces;
    r.putFile('file', 2 * F);
    assert.equal(space.source(0, 2 * F, r.fileOf('file', 0).source), 'ok');
    assert.equal(space.pageIn(0, 2 * F), 'ok');
    assert.equal(space.evictNow(0, F), 1);
    assert.equal(space.figures().discarded, 0);
    assert.equal(space.discard(F, F), 1);
    assert.equal(space.figures().discarded, 1);
    assert.equal(space.figures().lentEvicted, 1);
    r.keeper.close();
});

test('the clock lets go of a lent frame not used since its last pass: the body\'s hold goes,'
    + ' the next access lends it again; one used meanwhile stays', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', 2 * F);
    assert.equal(s.space.source(0, 2 * F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(1), fileByte(1));
    assert.equal(s.read(F + 1), fileByte(F + 1));
    for (let pass = 0; pass < 2; pass++)
    {
        s.space.trim(64);
        // Frame 1 used between the passes.
        assert.equal(s.read(F + 2), fileByte(F + 2));
    }
    assert.equal(s.space.figures().lentNow, 1, 'the frame not used let go of');
    assert.equal(s.space.figures().discarded, 0);
    assert.equal(s.space.figures().lentEvicted, 1);
    s.space.trim(64);
    s.space.trim(64);
    s.space.settle();
    assert.equal(s.space.figures().lentNow, 0);
    assert.equal(r.keeper.figures().entered, 0, 'the body free to go');
    assert.equal(r.keeper.coolNow('file'), true);
    assert.equal(s.read(5), fileByte(5), 'read back and lent again');
    assert.equal(s.space.figures().lentNow, 1);
});

test('frames let go of one after another while some thread is always inside a section: each'
    + ' body is left within two quiets, none waits on the next', async()=>{
    const r = await lentRun({ ram: 96 });
    const [s] = r.spaces;
    for (let block = 0; block < 8; block++)
    {
        r.putFile(`blocks/${block}`, F);
    }
    /** @type {import('./frames.js').FrameSource} */
    const source = { fill: ()=>false, writable: ()=>false,
        body: frame=>({ name: `blocks/${frame}`, offset: 0 }) };
    assert.equal(s.space.source(0, 8 * F, source), 'ok');
    const threads = [r.slot(), r.slot()];
    let most = 0;
    for (let step = 0; step < 64; step++)
    {
        // One thread enters before the other leaves: never a moment with none inside.
        threads[step % 2].enter();
        if (step > 0)
        {
            threads[(step + 1) % 2].leave();
        }
        const frame = step % 8;
        assert.equal(s.read(frame * F + 1), fileByte(1));
        assert.equal(s.space.unmap(frame * F, F), true);
        assert.equal(s.space.source(frame * F, F, source), 'ok');
        s.space.settle();
        most = Math.max(most, s.space.figures().leaving);
    }
    assert.ok(most <= 2, `${most} leaves waiting at once`);
    threads[1].leave();
    s.space.settle();
    assert.equal(r.keeper.figures().entered, 0);
});

test('the clock looks at each frame once a pass at most: a space smaller than the pages it'
    + ' looks at gives a lent frame its second chance all the same', async()=>{
    const r = await lentRun({ frames: 16, ram: 64 });
    const [s] = r.spaces;
    r.putFile('file', F);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(1), fileByte(1));
    s.space.trim(64);
    assert.equal(s.space.figures().lentNow, 1, 'trimmed, not let go of, in one pass');
    s.space.trim(64);
    assert.equal(s.space.figures().lentNow, 0, 'let go of at the next');
});

test('the clock\'s hand past the last chunk with a state page comes round to the first frame:'
    + ' 4097 frames, the first chunk alone used', async()=>{
    const r = await lentRun({ frames: 4097, ram: 64 });
    const [s] = r.spaces;
    r.putFile('file', F);
    assert.equal(s.space.source(5 * F, F, r.fileOf('file', 5).source), 'ok');
    assert.equal(s.read(5 * F + 1), fileByte(1));
    // Passes of 64 frames each: 4096 frames of the first chunk, then the second's one.
    let passes = 0;
    while (s.space.figures().lentNow > 0 && passes < 200)
    {
        s.space.trim(64);
        passes++;
    }
    assert.equal(s.space.figures().lentNow, 0, `let go of within two rounds (${passes})`);
    assert.ok(passes <= 2 * Math.ceil(4097 / 64) + 1, `${passes} passes`);
});

test('a nested lookup can reuse the source descriptor without changing the outer offset', async()=>{
    const r = await lentRun();
    r.putFile('file', 2 * F);
    const { source, counts } = r.fileOf('file', 0);
    const descriptor = { name: 'file', offset: 0 };
    source.body = frame=>{
        descriptor.offset = frame * F;
        return descriptor;
    };
    let nested = false;
    const other = r.reopen(0, { ...r.reader, prepareLend: name=>{
        if (!nested)
        {
            nested = true;
            other.space.fault(1);
        }
        return r.reader.prepareLend(name);
    } });
    assert.equal(other.space.source(0, 2 * F, source), 'ok');
    assert.equal(other.read(5), fileByte(5));
    assert.equal(other.read(F + 5), fileByte(F + 5));
    assert.equal(counts.fills, 0);
    assert.equal(other.space.unmap(0, 2 * F), true);
    other.space.settle();
    r.keeper.close();
});

test('a blocked lend throws LockHeld without a hold and rolls back on settle', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', F);
    const lock = new Int32Array(r.memory.buffer, s.at, 2);
    const holder = r.identities.join().id;
    // Another thread takes the frames' lock during lookup.
    const taking = { ...r.reader, prepareLend: (/** @type {string} */ name)=>{
        const lent = r.reader.prepareLend(name);
        Atomics.store(lock, 1, holder);
        return lent;
    } };
    const other = r.reopen(0, taking);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(other.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.throws(()=>other.space.fault(0), LockHeld);
    assert.equal(r.keeper.figures().entered, 0);
    Atomics.store(lock, 1, 0);
    other.space.settle();
    assert.deepEqual([s.space.figures().restoring, r.keeper.figures().entered], [0, 0],
        'nothing held');
    assert.equal(s.read(3), fileByte(3), 'the access again');
    assert.equal(s.space.unmap(0, F), true);
    s.space.settle();
    assert.equal(r.keeper.figures().entered, 0);
});

test('a frame mapped again to another source during lookup is not lent from'
    + ' the body it had: the new source\'s bytes are read, the old body let go of', async()=>{
    const r = await lentRun();
    r.putFile('file', F);
    const other = r.reopen(0, null);
    /** @type {import('./frames.js').FrameSource} */
    const nines = { fill: (_, bytes)=>{
        bytes.fill(9);
        return true;
    }, writable: ()=>false };
    let remapped = false;
    // Another thread unmaps the frame and gives it another source the moment the old
    // body is found.
    const remapping = { ...r.reader, prepareLend: (/** @type {string} */ name)=>{
        const lent = r.reader.prepareLend(name);
        if (!remapped)
        {
            remapped = true;
            assert.equal(other.space.unmap(0, F), true);
            assert.equal(other.space.source(0, F, nines), 'ok');
        }
        return lent;
    } };
    const reader = r.reopen(0, remapping);
    assert.equal(reader.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    const answer = reader.space.fault(0);
    assert.equal(remapped, true);
    assert.equal(other.read(3), 9, 'the new mapping before any discard');
    assert.equal(answer, 'later');
    assert.equal(reader.space.figures().lentNow, 0, 'not mapped onto the old body');
    assert.equal(r.keeper.figures().entered, 0, 'the old body let go of');
    // Given the new source, as a host gives every opening: its bytes from then on.
    assert.equal(reader.space.source(0, F, nines), 'ok');
    assert.equal(reader.read(3), 9, 'the new source\'s bytes');
});

for (const at of ['writable', 'body', 'fill writable'])
{
    test(`replacing a source during ${at} skips the next callback`, async()=>{
        const r = await lentRun();
        const [other] = r.spaces;
        let replaced = false;
        const replace = ()=>{
            replaced = other.space.unmap(0, F) && other.space.source(0, F, {
                writable: ()=>false, fill: ()=>true }) === 'ok';
        };
        /** @type {string[]} */
        const calls = [];
        const reader = r.reopen(0, at === 'fill writable' ? null : { ...r.reader,
            prepareLend: ()=>{
                calls.push('prepareLend');
                return null;
            } });
        assert.equal(reader.space.source(0, F, {
            writable: ()=>{
                calls.push('writable');
                if (at !== 'body')
                {
                    replace();
                }
                return false;
            },
            body: ()=>{
                calls.push('body');
                if (at === 'body')
                {
                    replace();
                }
                return { name: 'file', offset: 0 };
            },
            fill: ()=>{
                calls.push('fill');
                return true;
            },
        }), 'ok');
        const free = r.pages.free();
        const answer = reader.space.fault(0);
        assert.ok(replaced);
        assert.equal(answer, 'later');
        assert.deepEqual(calls, at === 'body' ? ['writable', 'body'] : ['writable']);
        assert.equal(r.pages.free(), free);
        r.keeper.close();
    });
}

test('a fill that replaces the next frame skips its writable and fill without a cache', async()=>{
    const r = await lentRun();
    const [other] = r.spaces;
    const { space } = r.reopen(0, null);
    /** @type {string[]} */
    const calls = [];
    let replaced = false;
    assert.equal(space.source(0, 2 * F, {
        writable: frame=>{
            calls.push(`writable ${frame}`);
            return false;
        },
        fill: frame=>{
            calls.push(`fill ${frame}`);
            if (frame === 0)
            {
                replaced = other.space.unmap(F, F) && other.space.source(F, F, {
                    writable: ()=>false, fill: ()=>true }) === 'ok';
            }
            return true;
        },
    }), 'ok');
    assert.equal(space.pin(0, 2 * F), 'later');
    assert.ok(replaced);
    assert.deepEqual(calls, ['writable 0', 'fill 0']);
    assert.equal(space.figures().restoring, 0);
    assert.equal(space.figures().resident, 1);
    r.keeper.close();
});

test('making room for a fill cannot lend the old body to a replacement source', async()=>{
    const r = await lentRun({ most: 1 });
    r.putFile('file', F);
    const [other] = r.spaces;
    const file = keeperFile(r.keeper);
    let lookups = 0;
    let replaced = false;
    const reader = r.reopen(0, { ...r.reader, prepareLend: name=>
        ++lookups === 1 ? null : r.reader.prepareLend(name) }, { ...file,
        evict: (name, view)=>{
            const saved = file.evict(name, view);
            replaced = other.space.unmap(0, F) && other.space.source(0, F, {
                writable: ()=>false, fill: (_, bytes)=>{
                    bytes.fill(9);
                    return true;
                } }) === 'ok';
            return saved;
        } });
    assert.equal(reader.space.map(F, F), 'ok');
    assert.equal(reader.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    const answer = reader.space.fault(0);
    assert.ok(replaced);
    assert.equal(answer, 'later');
    assert.equal(lookups, 1);
    assert.equal(reader.space.figures().lentNow, 0);
    assert.equal(other.read(3), 9);
    r.keeper.close();
});

test('a lookup that remaps the next frame leaves it for a retry with its new source', async()=>{
    const r = await lentRun();
    r.putFile('file', 2 * F);
    const other = r.reopen(0, null);
    /** @type {string[]} */
    const calls = [];
    const reader = r.reopen(0, { ...r.reader, prepareLend: name=>{
        calls.push('prepareLend');
        if (other.space.sourceOf(F) === null)
        {
            assert.equal(other.space.unmap(F, F), true);
            assert.equal(other.space.source(F, F, { fill: (_, bytes)=>{
                bytes.fill(9);
                return true;
            }, writable: ()=>false }), 'ok');
        }
        return r.reader.prepareLend(name);
    } });
    const { source, counts } = r.fileOf('file', 0);
    assert.equal(reader.space.source(0, 2 * F, { ...source,
        writable: frame=>{
            calls.push(`writable ${frame}`);
            return false;
        },
        body: frame=>{
            calls.push(`body ${frame}`);
            return { name: 'file', offset: frame * F };
        } }), 'ok');
    assert.equal(reader.space.pin(0, 2 * F), 'later');
    assert.deepEqual(calls, ['writable 0', 'body 0', 'prepareLend']);
    assert.equal(reader.read(3), fileByte(3));
    assert.equal(other.read(F + 3), 9);
    assert.equal(counts.fills, 0);
    assert.equal(reader.space.unmap(0, 2 * F), true);
    reader.space.settle();
    assert.equal(r.keeper.figures().entered, 0);
    r.keeper.close();
});

test('settle counts the leaves of bodies still waiting for quiet: a host that settles until'
    + ' nothing is left does not stop while a body is still held', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', F);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(3), fileByte(3));
    const inside = r.slot();
    inside.enter();
    assert.equal(s.space.unmap(0, F), true);
    assert.equal(s.space.settle(), 1, 'the body\'s leave still to come');
    assert.equal(r.keeper.figures().entered, 1);
    inside.leave();
    assert.equal(s.space.settle(), 0);
    assert.equal(r.keeper.figures().entered, 0);
});

test('an end begun on an opening given the cache and left to finish, its leaves waiting, is'
    + ' refused on an opening given none, which could not finish it', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', F);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(3), fileByte(3));
    const inside = r.slot();
    inside.enter();
    const bare = r.reopen(0, null);
    // Both closes on a thread that may not block: each answers at once.
    const atomics = /** @type {any} */ (Atomics);
    const wait = atomics.wait;
    atomics.wait = ()=>{
        throw new TypeError('no blocking here');
    };
    try
    {
        assert.equal(s.space.close({ end: true }), false, 'the end begun, its leave waiting');
        assert.throws(()=>bare.space.close({ end: true }), /given the cache/);
    }
    finally
    {
        atomics.wait = wait;
    }
    inside.leave();
    const again = r.reopen(0, r.reader);
    assert.equal(again.space.close({ end: true }), true);
    assert.equal(r.keeper.figures().entered, 0);
});

test('room made for one frame lets go of no more lent frames than the clock looked at pages',
    async()=>{
        const r = await lentRun({ frames: 160, ram: 80 });
        const [s] = r.spaces;
        // One body mapped at many frames: more lent frames than the clock looks at pages.
        const LENT = 64;
        r.putFile('block', F);
        /** @type {import('./frames.js').FrameSource} */
        const block = { fill: ()=>false, writable: ()=>false,
            body: ()=>({ name: 'block', offset: 0 }) };
        assert.equal(s.space.source(8 * F, LENT * F, block), 'ok');
        for (let frame = 8; frame < 8 + LENT; frame++)
        {
            s.read(frame * F);
        }
        // The RAM taken whole by frames, then every frame trimmed once: the next look evicts.
        let at = (8 + LENT) * F;
        while (r.pages.free() > 0)
        {
            assert.equal(s.space.map(at, F), 'ok');
            s.write(at, 1);
            at += F;
        }
        s.space.trim(1024);
        assert.equal(s.space.figures().lentNow, LENT, 'trimmed, all lent still');
        const looked = s.space.figures().looked;
        assert.equal(s.space.map(at, F), 'ok');
        s.write(at, 1);
        const clock = s.space.figures().looked - looked;
        const letGo = LENT - s.space.figures().lentNow;
        assert.ok(clock < LENT, `${clock} pages looked at`);
        assert.ok(letGo <= clock, `${letGo} lent frames let go of, ${clock} pages looked at`);
    });

test('an opening given a reader of another memory leaves alone the leaves of bodies another'
    + ' opening holds: only one given the space\'s cache lets them go', async()=>{
    const r = await lentRun();
    const other = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', F);
    other.putFile('file', F);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(3), fileByte(3));
    const inside = r.slot();
    inside.enter();
    assert.equal(s.space.unmap(0, F), true);
    inside.leave();
    const stranger = openFrames({ memory: r.memory, table: s.table, at: s.at,
        nullFrame: NULL_FRAME, pages: r.pages, quiet: r.quiet, pageFile: keeperFile(r.keeper),
        cache: other.reader, prefix: 'p0/' });
    stranger.settle();
    assert.equal(s.space.figures().leaving, 1, 'not its to leave');
    assert.equal(other.keeper.figures().entered, 0, 'the other cache untouched');
    s.space.settle();
    assert.equal(s.space.figures().leaving, 0);
    assert.equal(r.keeper.figures().entered, 0, 'left by an opening given the cache');
});

// Model a high root consistently in both the reader and its prepared index.
/** @param {ReturnType<typeof createReader>} reader */
const highRoot = reader=>{
    const shared = { memory: reader.shared.memory, root: 2 ** 32 };
    const { frameHolds } = reader;
    const index = Object.create(frameHolds.index, { place: { value: shared } });
    return { ...reader, shared, frameHolds: { ...frameHolds, index } };
};

test('a cache root at 4 GiB stays recorded across a lend through another index', async()=>{
    const r = await lentRun();
    r.putFile('file', 2 * F);
    const first = r.reopen(0, highRoot(r.reader));
    const second = r.spaces[0];
    const { source } = r.fileOf('file', 0);
    for (const opening of [first, second])
    {
        assert.equal(opening.space.source(0, 2 * F, source), 'ok');
    }
    assert.equal(first.read(3), fileByte(3));
    assert.equal(first.space.figures().lentNow, 1);
    assert.equal(second.read(F + 3), fileByte(F + 3));
    assert.equal(first.space.figures().lentNow, 1, 'the second index cannot lend');
    assert.equal(first.space.unmap(0, 2 * F), true);
    first.space.settle();
    assert.equal(r.keeper.figures().entered, 0);
});

test('a closed reader leaves a pending leave for a live reader of the same cache', async()=>{
    const r = await lentRun();
    const [s] = r.spaces;
    r.putFile('file', F);
    assert.equal(s.space.source(0, F, r.fileOf('file', 0).source), 'ok');
    assert.equal(s.read(3), fileByte(3));
    const inside = r.slot();
    inside.enter();
    assert.equal(s.space.unmap(0, F), true);
    r.reader.close();
    inside.leave();
    assert.equal(s.space.settle(), 1);
    assert.equal(r.keeper.figures().entered, 1);
    const live = createReader({ shared: r.keeper.shared, keeper: r.keeper.calls });
    assert.equal(r.reopen(0, live).space.settle(), 0);
    assert.equal(r.keeper.figures().entered, 0);
});

for (const short of [true, false])
{
    test(`a ${short ? 'short' : 'misaligned'} first body leaves the index for the first lend`,
        async()=>{
            const r = await lentRun({ ram: 96 });
            const [first] = r.spaces;
            r.putFile('file', short ? F - 1 : 2 * F);
            const { source, counts } = r.fileOf('file', 0);
            assert.equal(first.space.source(0, F, { ...source,
                body: ()=>({ name: 'file', offset: short ? 0 : 1 }) }), 'ok');
            assert.equal(first.read(3), fileByte(3));
            assert.equal(counts.fills, 1);
            assert.equal(r.keeper.figures().entered, 0);
            const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 20,
                disk: memoryDisk(), memory: pageArena(r.memory, r.pages) });
            await keeper.ready();
            const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
            assert.equal(reader.put('next', new Uint8Array(F).fill(17), ONLY_COPY), true);
            const second = r.reopen(0, reader);
            assert.equal(second.space.source(F, F, { writable: ()=>false, fill: ()=>false,
                body: ()=>({ name: 'next', offset: 0 }) }), 'ok');
            assert.equal(second.space.fault(1), 'ok');
            assert.equal(second.space.figures().lentNow, 1);
            assert.equal(second.read(F + 3), 17);
            assert.equal(second.space.unmap(0, 2 * F), true);
            second.space.settle();
            assert.equal(keeper.figures().entered, 0);
            keeper.close();
            r.keeper.close();
        });
}

for (const gap of [0, 64])
{
    test(`a stopped transfer blocks a stripe but close can retry (id gap ${gap})`, async()=>{
        const r = await lentRun({ spaces: 2 });
        const [first, second] = r.spaces;
        r.putFile('file', F);
        for (let i = 1; i < gap; i++)
        {
            assert.ok(r.reader.put(`other/${i}`, new Uint8Array(1)));
        }
        if (gap)
        {
            r.putFile('other', F);
        }
        const { source } = r.fileOf(gap ? 'other' : 'file', 0);
        second.space.source(0, F, source);
        assert.equal(second.read(3), fileByte(3));
        const dead = r.reopen(0, r.reader);
        dead.space.source(0, F, r.fileOf('file', 0).source);
        const { header } = r.reader.frameHolds.index;
        assert.ok(endingAfter((name, args)=>name === 'compareExchange' && args[0] === header,
            ()=>dead.space.fault(0)));
        // Bound a broken close even on a thread that can sleep.
        assert.equal(endingAfter(2000, ()=>assert.equal(second.space.close({ end: true }), false)),
            false, 'close spun on the other space');
        assert.equal(second.space.figures().ending, true);
        first.space.gone(dead.space.id);
        assert.equal(second.space.close({ end: true }), true);
        assert.equal(r.keeper.figures().entered, 0);
    });
}

for (const mismatch of ['memory', 'root'])
{
    test(`a different cache ${mismatch} skips both prepared and custom lookups`, async()=>{
        const r = await lentRun();
        r.putFile('file', 3 * F);
        const { source, counts } = r.fileOf('file', 0);
        const other = mismatch === 'memory' ? await lentRun() : r;
        const { reader } = other;
        const first = r.reopen(0, mismatch === 'memory' ? r.reader
            : highRoot(reader));
        assert.equal(first.space.source(0, 3 * F, source), 'ok');
        assert.equal(first.space.fault(0), 'ok');
        assert.equal(first.space.figures().lentNow, 1);
        let prepared = 0;
        let lent = 0;
        const builtIn = r.reopen(0, { ...reader, prepareLend: name=>{
            prepared++;
            return reader.prepareLend(name);
        } });
        const custom = r.reopen(0, { shared: reader.shared, unlend: reader.unlend, lend: name=>{
            lent++;
            return reader.lend(name);
        } });
        for (const [frame, opening] of [builtIn, custom].entries())
        {
            assert.equal(opening.space.source(0, 3 * F, source), 'ok');
            assert.equal(opening.read((frame + 1) * F + 7), fileByte((frame + 1) * F + 7));
        }
        assert.equal(counts.fills, 2);
        assert.deepEqual([prepared, lent], [0, 0]);
        assert.equal(first.space.unmap(0, 3 * F), true);
        first.space.settle();
        if (other !== r)
        {
            other.keeper.close();
        }
        r.keeper.close();
    });
}

test('fault propagates a body lookup error without filling the frame', async()=>{
    const r = await lentRun();
    const [{ space }] = r.spaces;
    const { source, counts } = r.fileOf('file', 0);
    const error = new Error('body lookup failed');
    source.body = ()=>{ throw error; };
    assert.equal(space.source(0, F, source), 'ok');
    assert.throws(()=>space.fault(0), e=>e === error);
    assert.equal(space.figures().restoring, 0);
    assert.equal(space.figures().zero, 1);
    assert.equal(counts.fills, 0);
    r.keeper.close();
});

test('a cold raise without room counts one fallback and fills by copy', async()=>{
    const r = await lentRun();
    r.putFile('file', F);
    const { source, counts } = r.fileOf('file', 0);
    const { space, read } = r.reopen(0, { ...r.reader, prepareLend: name=>{
        throw new NoRoom(name, F, 'busy');
    } });
    assert.equal(space.source(0, F, source), 'ok');
    assert.equal(read(5), fileByte(5));
    assert.equal(counts.fills, 1);
    assert.equal(space.figures().lendNoRoom, 1);
    r.keeper.close();
});

test('a writable error fails the fill with or without a cache', async()=>{
    const r = await lentRun();
    r.putFile('file', F);
    for (const cache of [null, r.reader])
    {
        const { space } = r.reopen(0, cache);
        const { source } = r.fileOf('file', 0, ()=>{ throw new Error('writable failed'); });
        assert.equal(space.source(0, F, source), 'ok');
        for (const read of [()=>space.fault(0), ()=>space.pin(0, F), ()=>space.pageIn(0, F)])
        {
            const before = space.figures().fillFailed;
            assert.equal(read(), 'failed');
            assert.equal(space.figures().fillFailed, before + 1);
        }
        assert.equal(space.unmap(0, F), true);
    }
    r.keeper.close();
});

test('replacing a source during prepareLend invalidates the candidate on the same opening',
    async()=>{
        const r = await lentRun();
        r.putFile('old', F);
        const reader = r.reopen(0, { ...r.reader, prepareLend: name=>{
            const found = r.reader.prepareLend(name);
            assert.equal(reader.space.source(0, F, { writable: ()=>false, fill: (_, bytes)=>{
                bytes.fill(9);
                return true;
            } }), 'ok');
            return found;
        } });
        assert.equal(reader.space.source(0, F, r.fileOf('old', 0).source), 'ok');
        const answer = reader.space.fault(0);
        assert.equal(reader.read(0), 9);
        assert.equal(answer, 'later');
        assert.equal(reader.space.figures().restoring, 0);
        assert.equal(r.keeper.figures().entered, 0);
        r.keeper.close();
    });

for (const found of [true, false])
{
    test(`a fault inside body waits for its own ${found ? 'lend' : 'fallback fill'}`, async()=>{
        const r = await lentRun();
        r.putFile('file', F);
        const [{ space, read }] = r.spaces;
        const { source, counts } = r.fileOf('file', 0);
        let calls = 0;
        let nested;
        assert.equal(space.source(0, F, { ...source, body: ()=>{
            if (++calls === 1)
            {
                nested = space.fault(0);
            }
            return found ? { name: 'file', offset: 0 } : null;
        } }), 'ok');
        assert.equal(space.fault(0), 'ok');
        assert.equal(nested, 'later');
        assert.equal(calls, 1);
        assert.equal(counts.fills, found ? 0 : 1);
        assert.equal(space.figures().restoring, 0);
        assert.equal(read(3), fileByte(3));
        r.keeper.close();
    });
}

for (const length of [1, 2])
{
    test(`an interrupted lend stops before mapping or further lookup (${length})`, async()=>{
        const r = await lentRun();
        const [s] = r.spaces;
        r.putFile('file', length * F);
        const lock = new Int32Array(r.memory.buffer, s.at, 2);
        const holder = r.identities.join().id;
        const other = r.reopen(0, { ...r.reader, prepareLend: name=>{
            const found = r.reader.prepareLend(name);
            Atomics.store(lock, 1, holder);
            return found;
        } });
        /** @type {number[]} */
        const calls = [];
        const { source, counts } = r.fileOf('file', 0, frame=>{
            calls.push(frame);
            return false;
        });
        const { space } = other;
        assert.equal(space.source(0, length * F, source), 'ok');
        const error = new Error('interrupted');
        const remove = serveWhileWaiting(()=>{
            Atomics.store(lock, 1, 0);
            throw error;
        });
        try
        {
            assert.throws(()=>length === 1 ? space.fault(0) : space.pin(0, length * F),
                e=>e === error);
        }
        finally
        {
            remove();
        }
        assert.deepEqual(calls, [0]);
        assert.equal(counts.fills, 0);
        assert.equal(placeOf(s.table, 0), -1);
        assert.equal(r.keeper.figures().entered, 0);
        const { restoring, lentNow } = space.figures();
        assert.deepEqual([restoring, lentNow], [0, 0]);
        r.keeper.close();
    });
}
