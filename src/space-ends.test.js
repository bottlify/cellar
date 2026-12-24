/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A space that ends while a thread of another looks at it, for a page or a run of its own: its
 * host gives the pages under its head back once the end is said done, so it is said so only
 * when nobody is about to take the lock that lay there.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { NULL_FRAME, closeTable } from './frames-space.fixture.js';
import { openFrames } from './frames.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { LockHeld } from './identity.js';

const F = 65536;
const MIB = 1 << 20;
const FRAMES = 256;
/** A head's own pages, whole ones, as no small range is. */
const HEAD = 8 * F;

/**
 * A run of 8 MiB with a page file, a space of this thread's and one of another's, whose head lies
 * in pages of its own, holding every page that is free.
 */
const two = async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ disk: memoryDisk() });
    await keeper.ready();
    const pageFile = await keeper.openPageFile();
    assert.ok(pageFile);
    assert.equal(run.place(F), NULL_FRAME);
    const theirs = openMemory(run.memory);
    /** @param {typeof run | typeof theirs} by */
    const made = by=>{
        const head = by.place(HEAD);
        const table = new Uint32Array(run.memory.buffer, by.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: head, slots: 4,
            identity: by.identity });
        const at = head + Math.ceil(quietBytes({ slots: 4 }) / 64) * 64;
        const space = openFrames({ memory: run.memory, table, at, nullFrame: NULL_FRAME,
            pages: by.pages, quiet, pageFile, prefix: `s${by.identity.id}/` });
        return { space, head, at };
    };
    const mine = made(run);
    const other = made(theirs);
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        assert.equal(other.space.map(frame * F, F), 'ok');
    }
    return { run, keeper, theirs, mine, other };
};

/**
 * The other space ended as this thread looks at whose it is for the `stop`th time, or after:
 * how often it looked, and the first byte of the pages given back that is not their next
 * taker's, -1 for none.
 *
 * @param {number} stop
 */
const stoppedAt = async stop=>{
    const { run, keeper, theirs, mine, other } = await two();
    const place = run.spaceOf(other.at) % run.pages.spaces;
    const { spaceAt } = run.pages;
    let ended = false;
    const ends = ()=>{
        ended ||= other.space.close({ end: true, left: true });
        if (ended)
        {
            theirs.give(other.head);
            assert.equal(theirs.place(HEAD), other.head, 'the next taker\'s');
            new Uint8Array(run.memory.buffer, other.head, HEAD).fill(0xff);
        }
    };
    let looks = 0;
    run.pages.spaceAt = there=>{
        const found = spaceAt(there);
        if (there === place && looks++ === stop)
        {
            ends();
        }
        return found;
    };
    mine.space.map(0, F);
    run.pages.spaceAt = spaceAt;
    if (!ended)
    {
        ends();
        assert.equal(ended, true, 'ended once it was let go of');
    }
    // This thread's opening of it, made by its place, is there yet as another thread is said gone.
    run.identities.gone(run.identities.join().id);
    const written = new Uint8Array(run.memory.buffer, other.head, HEAD)
        .findIndex(one=>one !== 0xff);
    mine.space.close({ end: true });
    theirs.close();
    keeper.close();
    run.close();
    return { looks, written };
};

test('a space whose end is asked as another\'s thread is about to look at it ends once that one is'
    + ' done: its pages, another\'s by then, are not written', async()=>{
    const { looks } = await stoppedAt(-1);
    assert.ok(looks > 2, `${looks} looks`);
    for (let stop = 0; stop < looks; stop++)
    {
        assert.equal((await stoppedAt(stop)).written, -1, `stopped at look ${stop} of ${looks}`);
    }
});

test('a thread that died in its look holds an end up till it is said gone, no longer', async()=>{
    const { run, keeper, theirs, mine, other } = await two();
    const space = run.spaceOf(other.at);
    const dead = openMemory(run.memory);
    assert.equal(dead.pages.lookIn(), true);
    let done = false;
    const end = run.endSpace(space).then(answer=>{
        done = true;
        return answer;
    });
    await new Promise(resolve=>setTimeout(resolve, 50));
    assert.equal(done, false, 'its pages may be written yet');
    // Its thread is known to have ended: its slot is let go of with no wait.
    run.identities.gone(dead.identity.id, { ended: true });
    const since = performance.now();
    assert.equal(await end, true);
    assert.ok(performance.now() - since < 500);
    assert.equal(run.spaceOf(other.at), -1);
    // Once told, no later end waits for it.
    assert.equal(mine.space.close({ end: true }), true);
    theirs.close();
    keeper.close();
    run.close();
});

test('two threads that end one space at once: each is told so, and none writes after', async()=>{
    const { run, keeper, theirs, mine, other } = await two();
    const space = run.spaceOf(other.at);
    const looker = openMemory(run.memory);
    assert.equal(looker.pages.lookIn(), true);
    const both = [run.endSpace(space), theirs.endSpace(space)];
    await new Promise(resolve=>setTimeout(resolve, 50));
    looker.pages.lookOut();
    // The first told gives the pages away at once, the other not told yet.
    const wrote = both.map(one=>one.then(answer=>{
        new Uint8Array(run.memory.buffer, other.head, HEAD).fill(0xff);
        return answer;
    }));
    assert.deepEqual(await Promise.all(wrote), [true, true]);
    assert.equal(new Uint8Array(run.memory.buffer, other.head, HEAD)
        .findIndex(one=>one !== 0xff), -1);
    mine.space.close({ end: true });
    looker.close();
    theirs.close();
    keeper.close();
    run.close();
});

test('two threads at the end of one space: a page it had, another\'s by then, is not given back by'
    + ' the one that comes second', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const theirs = openMemory(run.memory);
    const nullFrame = run.place(F);
    const words = run.place(FRAMES * 4);
    const head = run.place(HEAD);
    const table = new Uint32Array(run.memory.buffer, words, FRAMES);
    closeTable(table);
    const at = head + Math.ceil(quietBytes({ slots: 4 }) / 64) * 64;
    /** @param {typeof run | typeof theirs} by */
    const opened = by=>openFrames({ memory: run.memory, table, at, nullFrame, pages: by.pages,
        quiet: openQuiet({ memory: run.memory, at: head, slots: 4, identity: by.identity }) });
    const first = opened(run);
    const second = opened(theirs);
    assert.equal(first.map(0, 4 * F), 'ok');
    /** Pages of the run a host took and placed as the other thread ended the space. @type {number[]} */
    const placed = [];
    let kept = false;
    const { retake } = theirs.pages;
    theirs.pages.retake = (page, mark)=>{
        if (placed.length === 0 && !kept)
        {
            // It read that the page is the space's; the first thread would end the space now.
            try
            {
                first.settle();
            }
            catch (e){
                // Kept out till the page is given back: what is wanted.
                assert.ok(e instanceof LockHeld);
                kept = true;
                return retake(page, mark);
            }
            for (let one = run.pages.take(); one !== null; one = run.pages.take())
            {
                run.pages.placed(one.page);
                placed.push(one.page);
            }
            assert.ok(placed.includes(page));
        }
        return retake(page, mark);
    };
    assert.equal(second.close({ end: true }), true);
    theirs.pages.retake = retake;
    assert.ok(kept || placed.length > 0);
    assert.equal(first.figures().statePages, 0, 'given back once');
    assert.deepEqual(placed.filter(page=>!run.pages.taken(page)), [], 'the host\'s still');
    placed.forEach(page=>run.pages.give(page));
    theirs.close();
    run.close();
});
