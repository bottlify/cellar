import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createMemory, openMemory } from './memory.js';
import { NoRoom } from './reader.js';

const MIB = 1 << 20;
const PAGE = 65536;
/** @param {Awaited<ReturnType<typeof createMemory>>} run */
const heldOf = run=>run.pages.count - run.pages.free();
/** A run whose segment of small ranges is full. @param {{ threads?: number }} [options] */
const fullRun = async({ threads = 4 } = {})=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads, small: PAGE });
    while (run.figures().places.small.pages === 0)
    {
        run.place(64);
    }
    return run;
};

test('a thousand small ranges past the full segment take a few pages, given back with them',
    async()=>{
        const run = await createMemory({ memory: { hot: 16 * MIB } });
        for (let i = 0; i < MIB / 512; i++)
        {
            run.place(64);
        }
        const before = heldOf(run);
        const places = Array.from({ length: 1000 }, ()=>run.place(64));
        assert.ok(heldOf(run) - before <= 9, `${heldOf(run) - before} pages for 1000 ranges`);
        assert.equal(new Set(places).size, 1000);
        const bytes = new Uint8Array(run.memory.buffer);
        places.forEach((at, i)=>bytes.fill(i % 255 + 1, at, at + 512));
        assert.ok(places.every((at, i)=>bytes[at] === i % 255 + 1
            && bytes[at + 511] === i % 255 + 1));
        // Not in the order placed: a page is met full, part full and empty.
        for (let i = 0; i < 7; i++)
        {
            places.filter((_, at)=>at % 7 === i).forEach(at=>run.give(at));
        }
        assert.ok(heldOf(run) - before <= 1, `${heldOf(run) - before} pages left held`);
        assert.throws(()=>run.give(places[0]), /no range placed at/);
        const again = run.place(64);
        assert.ok(bytes.subarray(again, again + 512).every(byte=>byte === 0), 'zeros again');
        run.close();
    });

test('a range placed and given in turn past the full segment keeps one page', async()=>{
    const run = await fullRun();
    const before = heldOf(run);
    const first = run.place(20000);
    const page = Math.floor(first / PAGE);
    run.give(first);
    for (let i = 0; i < 100; i++)
    {
        const at = run.place(20000);
        assert.equal(Math.floor(at / PAGE), page);
        run.give(at);
    }
    assert.equal(heldOf(run), before);
    run.close();
});

test('a range in a small page grows in its block, is given by another thread, and a page start'
    + ' or a place in the middle is no range', async()=>{
    const run = await fullRun();
    const other = openMemory(run.memory);
    const at = run.place(1500);
    assert.equal(other.grow(at, 2048), at);
    assert.throws(()=>run.grow(at, 2049), /lies in a block of 2048 bytes/);
    const start = at - at % PAGE;
    for (const wrong of [start, at + 512, at + 1])
    {
        assert.throws(()=>run.give(wrong), /no range placed at/);
        assert.throws(()=>run.grow(wrong, 4096), RangeError);
    }
    assert.throws(()=>run.spansAt(start), /no spans placed at/);
    other.give(at);
    assert.throws(()=>other.give(at), /no range placed at/);
    other.close();
    run.close();
});

test('a thread gone leaves the others\' ranges in its small pages, and its own are given back',
    async()=>{
        const run = await fullRun();
        const other = openMemory(run.memory);
        const held = heldOf(run);
        const theirs = Array.from({ length: 300 }, ()=>other.place(64));
        const mine = run.place(64);
        const alone = Array.from({ length: 300 }, ()=>other.place(64));
        const bytes = new Uint8Array(run.memory.buffer);
        bytes.fill(7, mine, mine + 512);
        assert.ok(heldOf(run) > held + 3);
        run.identity.identities.gone(other.identity.id);
        assert.ok(bytes.subarray(mine, mine + 512).every(byte=>byte === 7), 'mine stays');
        assert.ok(heldOf(run) <= held + 1, `${heldOf(run) - held} pages held on`);
        for (const at of [theirs[0], alone[299]])
        {
            assert.throws(()=>run.give(at), /no range placed at/);
        }
        run.give(mine);
        const more = Array.from({ length: 300 }, ()=>run.place(64));
        more.forEach(at=>run.give(at));
        assert.ok(heldOf(run) <= held + 1, 'one empty page kept');
        run.close();
    });

test('a small range with no page free is as a run with none: -1 where it does not wait', async()=>{
    const run = await fullRun();
    /** @type {number[]} */
    const runs = [];
    for (let at = run.place(PAGE, { wait: false }); at >= 0; at = run.place(PAGE, { wait: false }))
    {
        runs.push(at);
    }
    while (run.place(512, { wait: false }) >= 0)
    {
        // The page there is, filled.
    }
    assert.throws(()=>run.place(512), /no room for 512 bytes/);
    run.give(runs[3]);
    assert.ok(run.place(512, { wait: false }) >= 0);
    run.close();
});

test('one empty page is kept beside pages part full too, and ranges gather in those', async()=>{
    const run = await fullRun();
    // Two pages, each with 4 KiB free at the most: no block of 32 KiB.
    const held = Array.from({ length: 28 }, ()=>run.place(4096));
    const first = run.place(32768);
    const page = Math.floor(first / PAGE);
    run.give(first);
    const before = heldOf(run);
    for (let i = 0; i < 50; i++)
    {
        const at = run.place(32768);
        assert.equal(Math.floor(at / PAGE), page, 'the page kept, not one taken anew');
        run.give(at);
        assert.equal(heldOf(run), before);
    }
    const small = run.place(512);
    assert.notEqual(Math.floor(small / PAGE), page, 'in a page part full');
    run.give(small);
    // Whatever goes in whatever order, one is kept at the most.
    held.forEach(at=>run.give(at));
    // The first page holds the range that filled the segment over.
    assert.equal(run.figures().places.small.pages, 2);
    run.close();
});

test('a small range grown past all its page or its segment holds has no room after it, as any: its'
    + ' holder places another', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB } });
    const inSegment = run.place(4096);
    while (run.figures().places.small.pages === 0)
    {
        run.place(32768);
    }
    const inPage = run.place(4096);
    for (const [at, bytes] of [[inPage, 262336], [inPage, 63489], [inSegment, 2 * MIB]])
    {
        assert.throws(()=>run.grow(at, bytes), e=>e instanceof NoRoom && e.reason === 'after',
            `${bytes}`);
    }
    assert.throws(()=>run.grow(inPage + 512, 262336), RangeError);
    run.give(inPage);
    run.give(inSegment);
    run.close();
});
