/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import * as advanced from './advanced.js';
import { spaceOf } from './frames.fixture.js';
import { createMemory } from './memory.js';

/**
 * The bytes a store holds, of its figures.
 *
 * @param {{ figures: () => { storedBytes: number, reservedBytes: number } }} store
 */
const sizesOf = store=>{
    const { storedBytes, reservedBytes } = store.figures();
    return { storedBytes, reservedBytes };
};

test('section pages share a version until a write and free the last backing range', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    assert.equal(typeof advanced.createSectionStore, 'function');
    const store = advanced.createSectionStore(run);
    const pages = store.index();
    const first = store.index();
    const second = store.index();
    pages.merge(0, 3, Uint8Array.of(7, 0), first);
    second.observe(0, pages);
    assert.ok(pages.get(0)?.buffer === run.memory.buffer);
    assert.equal(store.figures().storedBytes, 4096);
    pages.merge(0, 3, Uint8Array.of(8, 0), first);
    pages.merge(0, 3, Uint8Array.of(7, 9), second);
    assert.deepEqual([...pages.get(0)?.subarray(3, 5) ?? []], [8, 9]);
    assert.deepEqual([...second.get(0)?.subarray(3, 5) ?? []], [7, 9]);
    first.clear();
    second.clear();
    assert.equal(store.figures().storedBytes, 4096);
    pages.merge(0, 3, Uint8Array.of(0, 0));
    assert.deepEqual(sizesOf(store), { storedBytes: 0, reservedBytes: 0 });
    run.close();
});

test('sparse section slots are cleared on reuse and returned on a failed merge', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    assert.equal(typeof advanced.createSectionStore, 'function');
    let denied = false;
    const store = advanced.createSectionStore({ memory: run.memory, give: run.give,
        place: bytes=>{
            if (denied)
            {
                throw new Error('full');
            }
            return run.place(bytes);
        } });
    const pages = store.index();
    for (let k = 0; k < 15; k++)
    {
        pages.merge(k, 0, Uint8Array.of(44));
    }
    const seen = store.index();
    // Two new slots are needed only if a reader holds the current page.
    const reader = store.index();
    reader.observe(0, pages);
    denied = true;
    assert.throws(()=>pages.merge(0, 2, Uint8Array.of(2), seen), /full/);
    assert.equal(pages.get(0)?.[2], 0);
    assert.equal(seen.size, 0);
    assert.equal(store.figures().storedBytes, 15 * 4096);
    reader.clear();
    pages.merge(0, 2, Uint8Array.of(2), seen);
    assert.equal(pages.get(0)?.[2], 2);
    assert.equal(seen.get(0)?.[2], 2);
    seen.clear();
    pages.delete(4);
    pages.merge(25, 4095, Uint8Array.of(18));
    assert.equal(pages.get(25)?.[0], 0);
    pages.clear();
    assert.equal(store.figures().reservedBytes, 0);
    run.close();
});

test('a sole observer can update a full range in place until another observer joins', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    try
    {
        let placed = 0;
        const store = advanced.createSectionStore({ memory: run.memory, give: run.give,
            place: bytes=>{
                if (placed)
                {
                    throw new Error('no spare range');
                }
                placed++;
                return run.place(bytes);
            } });
        const pages = store.index();
        const writer = store.index();
        const other = store.index();
        for (let key = 0; key < 16; key++)
        {
            pages.merge(key, 0, Uint8Array.of(key + 1), writer);
        }
        const original = writer.get(0);
        pages.merge(0, 0, Uint8Array.of(71), writer);
        assert.equal(pages.get(0), original);
        assert.equal(writer.get(0)?.[0], 71);
        other.observe(0, pages);
        assert.throws(()=>pages.merge(0, 0, Uint8Array.of(72), writer), /no spare range/);
        assert.equal(other.get(0)?.[0], 71);
        assert.equal(pages.get(0)?.[0], 71);
        assert.equal(writer.get(0)?.[0], 71);
        pages.merge(1, 0, Uint8Array.of(0), writer);
        assert.equal(pages.get(1), undefined);
        assert.equal(writer.get(1), undefined);
        assert.equal(store.figures().storedBytes, 15 * 4096);
        pages.merge(0, 0, Uint8Array.of(72), writer);
        assert.equal(other.get(0)?.[0], 71);
        assert.equal(pages.get(0)?.[0], 72);
        assert.equal(writer.get(0), pages.get(0));
        pages.clear();
        writer.clear();
        other.clear();
        assert.deepEqual(sizesOf(store), { storedBytes: 0, reservedBytes: 0 });
    }
    finally
    {
        run.close();
    }
});

test('stale private versions merge sibling edits without a third page or a new range',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        try
        {
            let full = false;
            const store = advanced.createSectionStore({ memory: run.memory, give: run.give,
                place: bytes=>{
                    if (full)
                    {
                        throw new Error('full');
                    }
                    return run.place(bytes);
                } });
            const pages = store.index();
            const stale = store.index();
            pages.merge(0, 0, Uint8Array.of(7, 0), stale);
            pages.merge(0, 0, Uint8Array.of(8, 0));
            for (let key = 1; key <= 14; key++)
            {
                pages.merge(key, 0, Uint8Array.of(key));
            }
            full = true;
            const history = stale.get(0);
            const current = pages.get(0);
            pages.merge(0, 0, Uint8Array.of(7, 9), stale);
            assert.equal(stale.get(0), history);
            assert.equal(pages.get(0), current);
            assert.deepEqual([...history?.subarray(0, 2) ?? []], [7, 9]);
            assert.deepEqual([...current?.subarray(0, 2) ?? []], [8, 9]);
            pages.merge(0, 0, Uint8Array.of(0, 0), stale);
            assert.equal(stale.size, 0);
            assert.equal(pages.get(0), undefined);
            assert.equal(store.figures().storedBytes, 14 * 4096);
            pages.clear();
            assert.deepEqual(sizesOf(store), { storedBytes: 0, reservedBytes: 0 });
        }
        finally
        {
            run.close();
        }
    });

test('merging borrowed bytes does not overwrite the source before it is read', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    try
    {
        const store = advanced.createSectionStore(run);
        for (const previous of [true, false])
        {
            const pages = store.index();
            const seen = store.index();
            pages.merge(0, 0, Uint8Array.of(2, 4, 6, 8), seen);
            pages.merge(0, 0, Uint8Array.of(1, 3, 5, 7));
            const input = (previous ? seen : pages).get(0);
            assert.ok(input);
            pages.merge(0, 1, input.subarray(0, 3), seen);
            const tail = previous ? [2, 4, 6] : [1, 3, 5];
            assert.deepEqual([...pages.get(0)?.subarray(0, 4) ?? []], [1, ...tail]);
            assert.deepEqual([...seen.get(0)?.subarray(0, 4) ?? []], [2, ...tail]);
            pages.clear();
            seen.clear();
            assert.equal(store.figures().reservedBytes, 0);
        }
    }
    finally
    {
        run.close();
    }
});

test('stale clears release each version only on its own last nonzero byte', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const store = advanced.createSectionStore(run);
    const page = store.index();
    const seen = store.index();
    page.merge(0, 0, Uint8Array.of(7, 8, 0, 0), seen);
    page.merge(0, 4095, Uint8Array.of(6));
    page.merge(0, 0, new Uint8Array(4), seen);
    assert.equal(seen.size, 0);
    assert.equal(page.get(0)?.[4095], 6);
    const view = page.get(0);
    assert.ok(view);
    page.merge(0, 4094, view.subarray(4095));
    page.merge(0, 4095, Uint8Array.of(0));
    assert.equal(page.get(0)?.[4094], 6);
    page.merge(0, 4094, Uint8Array.of(0));
    assert.equal(store.figures().reservedBytes, 0);
    run.close();
});

test('capture at capacity keeps offsets, holes, observers and the last page owner', async()=>{
    const F = 65536;
    const s = await spaceOf(4, 3);
    const { memory, pages, space } = s;
    const store = advanced.createSectionStore({ memory, pages,
        give: ()=>assert.fail('wrong owner'), place: ()=>assert.fail('second copy') });
    assert.equal(space.map(0, 3 * F), 'ok');
    assert.equal(pages.free(), 0);
    s.write(11, 42);
    s.write(2 * F + 1, 21);
    s.write(3 * F - 1, 53);
    const where = space.where(0);
    assert.equal(store.capture(space.takeResident, 0, F, 5), null);
    assert.equal(store.capture(space.takeResident, 0, F + 1, 0), null);
    assert.equal(s.read(11), 42);
    const slot = s.quiet.join();
    s.quiet.enter(slot);
    assert.equal(store.capture(space.takeResident, 0, 3 * F, 4 * F), null);
    s.quiet.leave(slot);
    const frames = store.capture(space.takeResident, 0, 3 * F, 4 * F);
    assert.ok(frames);
    const [a, blank, b] = frames;
    assert.equal('captureFigures' in store, false, 'one method of figures');
    const captured = store.figures();
    assert.equal(captured.tried, 4);
    assert.equal(captured.triedBytes, 8 * F + 1);
    assert.equal(captured.taken, 1);
    assert.equal(captured.takenBytes, 3 * F);
    assert.deepEqual(captured.refused, { alignment: 2, quiet: 1 });
    assert.equal(captured.returned, 1);
    assert.deepEqual(captured.byFill.slice(0, 3), [1, 1, 1]);
    assert.deepEqual(captured.rangesByFill.slice(0, 3), [0, 1, 1]);
    assert.ok(captured.scanMs >= 0);
    captured.byFill[1] = -1;
    assert.equal(store.figures().byFill[1], 1);
    assert.equal(pages.free(), 1);
    assert.equal(a.get(64)?.byteOffset, where);
    assert.equal(a.get(64)?.[11], 42);
    assert.equal(blank.size, 0);
    assert.equal(b.get(96)?.[1], 21);
    assert.equal(b.get(111)?.[4095], 53);
    assert.deepEqual(sizesOf(store), { storedBytes: 3 * 4096, reservedBytes: 2 * F });
    const earlier = store.index();
    earlier.observe(64, a);
    a.merge(64, 11, Uint8Array.of(0));
    assert.equal(a.size, 0);
    assert.equal(earlier.get(64)?.[11], 42);
    b.merge(96, 1, Uint8Array.of(0));
    assert.equal(b.get(96), undefined);
    b.merge(97, 3, Uint8Array.of(82));
    assert.equal(b.get(97)?.[3], 82);
    assert.equal(b.get(97)?.[11], 0);
    space.close({ end: true });
    assert.equal(b.get(111)?.[4095], 53);
    b.clear();
    earlier.clear();
    const after = store.figures();
    assert.equal(after.returned, 3);
    assert.ok(after.heldMs >= 0);
    assert.equal(after.rangesByFill.reduce((n, count)=>n + count, 0), 0);
    assert.equal(pages.free(), pages.count);
    assert.deepEqual(sizesOf(store), { storedBytes: 0, reservedBytes: 0 });
});

test('capture counts individual nonzero bytes for every word mask including the high byte',
    async()=>{
        const s = await spaceOf(2, 1);
        const { memory, pages, space } = s;
        const store = advanced.createSectionStore({ memory, pages,
            give: ()=>assert.fail('wrong owner'), place: ()=>assert.fail('unexpected copy') });
        assert.equal(space.map(0, 65536), 'ok');
        const base = space.where(0);
        const bytes = new Uint8Array(memory.buffer, base, 65536);
        for (let mask = 0; mask < 16; mask++)
        {
            for (let i = 0; i < 4096; i++)
            {
                bytes[mask * 4096 + i] = mask & (1 << (i % 4)) ? (i & 255) | 128 : 0;
            }
        }
        const frames = store.capture(space.takeResident, 0, 65536, 0);
        assert.ok(frames);
        const [index] = frames;
        assert.equal(index.size, 15);
        const zeros = new Uint8Array(4096);
        for (let mask = 1; mask < 16; mask++)
        {
            const last = 4092 + 31 - Math.clz32(mask);
            index.merge(mask, 0, zeros.subarray(0, last));
            assert.ok(index.get(mask)?.[last]);
            index.merge(mask, last, zeros.subarray(0, 1));
            assert.equal(index.get(mask), undefined);
        }
        assert.equal(index.size, 0);
        assert.equal(store.figures().reservedBytes, 0);
        space.close({ end: true });
        assert.equal(pages.free(), pages.count);
    });

test('a store\'s figures of ranges by fill are kept as they change, as a walk of its pages counts'
    + ' them', async()=>{
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    const store = advanced.createSectionStore(run);
    const indices = Array.from({ length: 4 }, ()=>store.index());
    let seed = 7;
    const next = (/** @type {number} */ n)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
    };
    /** The live ranges by their pages taken, from every page an index holds. */
    const walked = ()=>{
        /** @type {Map<number, Set<number>>} */
        const ranges = new Map();
        for (const index of indices)
        {
            for (const key of index.keys())
            {
                const at = /** @type {Uint8Array} */ (index.get(key)).byteOffset;
                const range = ranges.get(at >>> 16) ?? new Set();
                ranges.set(at >>> 16, range.add(at));
            }
        }
        const byFill = new Array(17).fill(0);
        for (const pages of ranges.values())
        {
            byFill[pages.size]++;
        }
        return byFill;
    };
    for (let step = 0; step < 3000; step++)
    {
        const index = indices[next(4)];
        const key = next(48);
        const kind = next(10);
        if (kind < 6)
        {
            const bytes = Uint8Array.of(next(2) * (1 + next(255)), next(3));
            index.merge(key, next(4000), bytes, next(2) ? indices[next(4)] : undefined);
        }
        else if (kind < 8)
        {
            index.observe(key, indices[next(4)]);
        }
        else if (kind < 9)
        {
            index.delete(key);
        }
        else if (next(8) === 0)
        {
            index.clear();
        }
        assert.deepEqual(store.figures().rangesByFill, walked(), `step ${step}`);
    }
    indices.forEach(index=>index.clear());
    assert.deepEqual(store.figures().rangesByFill, new Array(17).fill(0));
    run.close();
});
