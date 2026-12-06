/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from './test.fixture.js';
import { RANGE_UNIT, WASM_PAGE, bytesOf, createArena } from './arena.js';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';

test('ranges are taken apart from each other, aligned, rounded to a unit', ()=>{
    const arena = createArena({ most: 16 * WASM_PAGE });
    const a = arena.take(100);
    const b = arena.take(RANGE_UNIT + 1);
    const c = arena.take(RANGE_UNIT, 4 * RANGE_UNIT);
    assert.equal(a, 0);
    assert.equal(b, RANGE_UNIT, 'a range of 100 bytes takes a unit');
    assert.equal(c % (4 * RANGE_UNIT), 0, 'aligned as asked');
    assert.ok(c >= b + 2 * RANGE_UNIT, 'past the one before');
    // What alignment left free is placed in next.
    assert.equal(arena.take(RANGE_UNIT), 3 * RANGE_UNIT);
});

test('a range given back is placed again, and free ranges that touch become one', ()=>{
    const arena = createArena({ most: 16 * WASM_PAGE, bytes: WASM_PAGE });
    const ranges = Array.from({ length: 16 }, ()=>arena.take(RANGE_UNIT));
    assert.deepEqual(ranges, Array.from({ length: 16 }, (_, i)=>i * RANGE_UNIT));
    assert.equal(arena.memory.buffer.byteLength, WASM_PAGE, 'one page holds them');
    for (const at of [RANGE_UNIT, 3 * RANGE_UNIT, 2 * RANGE_UNIT])
    {
        arena.give(at, RANGE_UNIT);
    }
    assert.equal(arena.take(3 * RANGE_UNIT), RANGE_UNIT, 'three given back, one range again');
    assert.equal(arena.memory.buffer.byteLength, WASM_PAGE, 'nothing grown for it');
});

test('the memory grows a page at a time for a range, up to its most, never past', ()=>{
    const arena = createArena({ most: 4 * WASM_PAGE, bytes: 0 });
    assert.equal(arena.memory.buffer.byteLength, 0);
    const old = new Uint8Array(arena.memory.buffer);
    const a = arena.take(WASM_PAGE + 1);
    assert.equal(a, 0);
    assert.equal(arena.memory.buffer.byteLength, 2 * WASM_PAGE);
    const view = bytesOf(arena.memory, old);
    assert.notEqual(view, old, 'a view made again past the growth');
    assert.equal(bytesOf(arena.memory, view), view, 'and kept while it is whole');
    // The free tail of the first range's last page, grown into.
    assert.equal(arena.take(2 * WASM_PAGE), WASM_PAGE + RANGE_UNIT);
    assert.equal(arena.memory.buffer.byteLength, 4 * WASM_PAGE);
    assert.equal(arena.take(WASM_PAGE - RANGE_UNIT + 1), -1, 'the most is the most');
    assert.equal(arena.take(WASM_PAGE - RANGE_UNIT), 3 * WASM_PAGE + RANGE_UNIT, 'what is left');
    assert.equal(arena.memory.buffer.byteLength, 4 * WASM_PAGE);
});

test('a view of the memory is of a fixed length, as every host API takes', ()=>{
    const arena = createArena({ most: 2 * WASM_PAGE });
    const buffer = /** @type {any} */ (arena.memory.buffer);
    assert.equal(buffer.growable === true || buffer.resizable === true, false);
    assert.equal(buffer instanceof SharedArrayBuffer, true, 'shared where the host shares');
});

test('nonsense is refused', ()=>{
    const arena = createArena({ most: WASM_PAGE });
    assert.throws(()=>arena.take(0), RangeError);
    assert.throws(()=>arena.take(10, 3), RangeError);
    assert.throws(()=>arena.give(5, 10), RangeError);
    assert.throws(()=>createArena({ most: 0 }), RangeError);
    assert.throws(()=>createArena({ most: RANGE_UNIT - 1, bytes: 0 }), RangeError, 'not one range');
    assert.throws(()=>createArena({ most: WASM_PAGE, bytes: 2 * WASM_PAGE }), RangeError);
});

test('taken and given at random, ranges never overlap, and all given back is one range again',
    ()=>{
        const most = 64 * WASM_PAGE;
        const arena = createArena({ most, bytes: 0 });
        /** @type {Map<number, number>} */
        const held = new Map();
        let seed = 7;
        const next = (/** @type {number} */ n)=>{
            seed = (seed * 1103515245 + 12345) >>> 0;
            return seed % n;
        };
        for (let round = 0; round < 5000; round++)
        {
            if (held.size > 0 && next(3) === 0)
            {
                const keys = [...held.keys()];
                const at = keys[next(keys.length)];
                arena.give(at, /** @type {number} */ (held.get(at)));
                held.delete(at);
                continue;
            }
            const bytes = 1 + next(5 * RANGE_UNIT);
            const align = RANGE_UNIT << next(4);
            const at = arena.take(bytes, align);
            if (at < 0)
            {
                continue;
            }
            assert.equal(at % align, 0);
            const length = Math.ceil(bytes / RANGE_UNIT) * RANGE_UNIT;
            assert.ok(at + length <= arena.memory.buffer.byteLength, 'inside the memory');
            for (const [other, otherBytes] of held)
            {
                const otherLength = Math.ceil(otherBytes / RANGE_UNIT) * RANGE_UNIT;
                assert.ok(at + length <= other || other + otherLength <= at,
                    `${at}+${length} overlaps ${other}+${otherLength}`);
            }
            held.set(at, bytes);
        }
        for (const [at, bytes] of held)
        {
            arena.give(at, bytes);
        }
        const size = arena.memory.buffer.byteLength;
        assert.equal(arena.take(size), 0, 'the whole memory, one range');
    });

test('the most is one bound for every range, whether the memory starts at it or grows to it', ()=>{
    for (const bytes of [0, RANGE_UNIT])
    {
        const arena = createArena({ most: RANGE_UNIT, bytes });
        assert.equal(arena.take(RANGE_UNIT), 0, `from ${bytes}: the one range there is`);
        assert.equal(arena.take(RANGE_UNIT), -1, `from ${bytes}: none past the most`);
    }
    const odd = createArena({ most: WASM_PAGE + 5000, bytes: 0 });
    assert.equal(odd.take(WASM_PAGE + RANGE_UNIT), 0, 'whole units of the most');
    assert.equal(odd.take(RANGE_UNIT), -1);
});

test('a range given back free already, in part or whole, or of no length is refused, and the'
    + ' free ranges stay apart', ()=>{
    const arena = createArena({ most: 16 * RANGE_UNIT, bytes: 0 });
    const a = arena.take(4 * RANGE_UNIT);
    const b = arena.take(4 * RANGE_UNIT);
    arena.give(a, 4 * RANGE_UNIT);
    assert.throws(()=>arena.give(a, 4 * RANGE_UNIT), RangeError, 'twice');
    assert.throws(()=>arena.give(a + RANGE_UNIT, RANGE_UNIT), RangeError, 'inside a free range');
    assert.throws(()=>arena.give(b - RANGE_UNIT, 2 * RANGE_UNIT), RangeError, 'over its end');
    assert.throws(()=>arena.give(b + 8 * RANGE_UNIT, RANGE_UNIT), RangeError, 'into the free tail');
    for (const given of [0, -RANGE_UNIT, 0.5, NaN])
    {
        assert.throws(()=>arena.give(b, given), RangeError, `${given} bytes`);
    }
    arena.give(b, 4 * RANGE_UNIT);
    assert.equal(arena.take(16 * RANGE_UNIT), 0, 'all one range again, none given out twice');
});

test('an alignment is a power of two read whole, not its low 32 bits', ()=>{
    const arena = createArena({ most: WASM_PAGE });
    for (const align of [2 ** 32 + 1, 2 ** 33 + 2 ** 12, 2 ** 40, 3 * 2 ** 32])
    {
        assert.throws(()=>arena.take(RANGE_UNIT, align), RangeError, `${align}`);
    }
    assert.equal(arena.take(RANGE_UNIT, 2 ** 16), 0);
});

test('a take and a give make nothing: the free list is edited in place', async()=>{
    const arena = createArena({ bytes: 16 * WASM_PAGE, most: 16 * WASM_PAGE });
    // Free ranges either side, so a take splits one and a give merges again.
    const kept = [arena.take(RANGE_UNIT), arena.take(RANGE_UNIT), arena.take(RANGE_UNIT)];
    arena.give(kept[1], RANGE_UNIT);
    const empty = ()=>undefined;
    const split = await bytesPerCall(()=>{
        const at = arena.take(RANGE_UNIT, 2 * RANGE_UNIT);
        arena.give(at, RANGE_UNIT);
        return undefined;
    }, { calls: 4000, empty });
    const exact = await bytesPerCall(()=>{
        const at = arena.take(RANGE_UNIT);
        arena.give(at, RANGE_UNIT);
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(split < NOISE_BYTES && exact < NOISE_BYTES, `${split.toFixed(1)} and`
        + ` ${exact.toFixed(1)} bytes a take`
        + ` and give: ${allocatedWhere()}`);
});

test('an arena the engine has no room for is Cellar\'s RangeError, naming what was asked, the'
    + ' engine\'s own its cause', { skip: process.platform !== 'linux'
    && 'needs a shell\'s ulimit' }, ()=>{
    // A process allowed 2 GB of address space: a memory of 1 GiB at first is refused
    // by the engine, as under a container's limit.
    const arena = new URL('./arena.js', import.meta.url).href;
    const script = `import('${arena}').then(({ createArena })=>{`
        + ' try { createArena({ bytes: 2 ** 30, most: 2 ** 32 }); console.log("made"); }'
        + ' catch (e) { console.log(JSON.stringify({ name: e.name, message: e.message,'
        + ' cause: String(e.cause) })); } })';
    const run = spawnSync('bash', ['-c', `ulimit -v 2000000; exec "${process.execPath}"`
        + ' --input-type=module -e "$0"', script], { encoding: 'utf8' });
    const said = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
    assert.equal(said.name, 'RangeError', run.stdout + run.stderr);
    assert.match(said.message,
        /^memory: this engine made no shared memory32 of 1073741824 bytes, 4294967296 at most/);
    assert.match(said.cause, /WebAssembly\.Memory/);
});
