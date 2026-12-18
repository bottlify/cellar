/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { FRAME_BYTES as F, FRAME_CHECK, FRAME_OUT, FRAME_SEAM, deltaOf,
    isUnmapped } from '../src/frame-table.js';
import { NULL_FRAME } from '../src/frames.fixture.js';
import { lentRun } from '../src/frames-lent.fixture.js';

const tight = process.argv.includes('--tight');
const r = await lentRun({ frames: 1024, ram: tight ? 560 : 768, spaces: 2, most: 384,
    budget: 16 << 20 });
const [{ space, write, read }, other] = r.spaces;

/** @param {string} stage @param {typeof r} [run] */
function measure(stage, run = r){
    const entries = run.spaces[0].table;
    const deltas = new Set();
    let mapped = 0, out = 0, runs = 0, longest = 0, length = 0;
    let checks = 0, seams = 0;
    for (const [i, entry] of entries.entries())
    {
        if (entry & FRAME_OUT || isUnmapped(entries, i, NULL_FRAME))
        {
            out += entry & FRAME_OUT ? 1 : 0;
            length = 0;
            continue;
        }
        mapped++;
        checks += entry & FRAME_CHECK ? 1 : 0;
        seams += entry & FRAME_SEAM ? 1 : 0;
        const delta = deltaOf(entry);
        deltas.add(delta);
        if (!length || delta !== deltaOf(entries[i - 1]))
        {
            runs++;
            length = 0;
        }
        longest = Math.max(longest, ++length);
    }
    console.log(stage, mapped, out, runs, deltas.size, longest, checks, seams,
        run.pages.free(), run.memory.buffer.byteLength / F);
    return runs;
}

console.log('stage resident out runs deltas longest checked seams free memoryPages');
let next = 0;
/** @param {number} size */
function add(size){
    assert.equal(space.map(next * F, size * F), 'ok');
    for (let i = next; i < next + size; i++)
    {
        write(i * F, i % 251);
    }
    next += size;
}
for (const stage of ['alone', 'peer', 'cache'])
{
    for (const [i, size] of [1, 3, 32, 2, 1, 8, 24, 25].entries())
    {
        if (stage === 'peer')
        {
            assert.equal(other.space.map(i * F, F), 'ok');
        }
        if (stage === 'cache')
        {
            r.putFile('asset' + i, 16 * F);
        }
        add(size);
    }
    measure(stage);
}
space.trim(r.pages.count);
measure('trim');
for (let i = 16; i < 80; i += 4)
{
    space.unmap(i * F, F);
}
space.settle();
measure('holes');
for (let i = 0; i < 8; i++)
{
    assert.ok(r.pages.take());
}
for (let i = 76; i >= 16; i -= 4)
{
    assert.equal(space.map(i * F, F), 'ok');
    write(i * F, i);
}
measure('reuse');
for (let i = 100; i < 164; i += 8)
{
    space.evictNow(i * F, 4 * F);
}
space.settle();
measure('evict');
for (let i = 163; i >= 100; i--)
{
    assert.equal(read(i * F), i);
}
const restored = measure('restore');
assert.equal(space.source(next * F, 4 * F, r.fileOf('asset0', next).source), 'ok');
assert.equal(space.pageIn(next * F, 4 * F), 'ok');
assert.equal(space.figures().lent, 4);
measure('lend');
assert.equal(space.pin(200 * F, 2 * F), 'ok');
const epoch = space.epoch();
assert.equal(space.detach(200 * F, 2 * F, 800 * F), 'ok');
measure('detach');
space.release(200 * F, 2 * F, epoch);
next += 4;
for (let i = 0; i < 8; i++)
{
    add(24);
}
measure('pressure');
for (let i = 0; i < 96; i++)
{
    assert.equal(read(((i * 37) % 96) * F), (i * 37) % 96);
}
const faults = measure('faults');
const binding = other.space.share(0, 2 * F);
assert.ok(binding);
assert.ok(space.share(24 * F, 2 * F, binding));
measure('shared');

const slot = r.slot();
slot.enter();
const free = r.pages.free();
space.unmap(16 * F, F);
space.settle();
assert.equal(r.pages.free(), free);
slot.leave();
space.settle();
assert.equal(r.pages.free(), free + 1);
if (process.argv.includes('--check'))
{
    assert.equal(restored, 1);
    assert.ok(faults < (tight ? 140 : 10));
}

// A peer reuses pages while the process is out. Faults return out of order.
const busy = await lentRun({ frames: 1024, ram: 768, spaces: 2, budget: 16 << 20 });
const [processSpace, competitor] = busy.spaces;
assert.equal(processSpace.space.map(0, 192 * F), 'ok');
for (let i = 0; i < 192; i++)
{
    processSpace.write(i * F, i);
}
processSpace.space.evictNow(0, 192 * F);
processSpace.space.settle();
assert.equal(competitor.space.map(0, 352 * F), 'ok');
/** @param {typeof processSpace} target */
function readScattered(target){
    for (let i = 0; i < 192; i++)
    {
        const frame = i * 37 % 192;
        assert.equal(target.read(frame * F), frame);
    }
}
readScattered(processSpace);
const displaced = measure('displaced', busy);
const { pagesIn, alternatePages, fallbackPages } = processSpace.space.figures();
console.log('restored', pagesIn, 'alternate', alternatePages, 'single takes', fallbackPages);
assert.equal(pagesIn, 192);
if (process.argv.includes('--check'))
{
    assert.ok(displaced < 12);
    assert.ok(alternatePages > 0);
    assert.equal(fallbackPages, 0);
}

// Clean pages can be filled again after cache growth covers only part of their extent.
const cached = await lentRun({ frames: 1024, ram: 768, budget: 40 << 20 });
const [image] = cached.spaces;
assert.equal(image.space.source(0, 192 * F, {
    fill(frame, bytes){
        bytes[0] = frame;
        return true;
    },
    writable: ()=>false,
}), 'ok');
assert.equal(image.space.pageIn(0, 192 * F), 'ok');
image.space.evictNow(0, 192 * F);
image.space.settle();
for (let i = 0; i < 20; i++)
{
    cached.putFile('asset' + i, 16 * F);
}
readScattered(image);
const refilled = measure('refilled', cached);
assert.equal(image.space.figures().filled, 384);
if (process.argv.includes('--check'))
{
    assert.ok(refilled < 12);
}
