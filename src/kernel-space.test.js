/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's bytes held by the crate (`rust/src/space.rs`) against `pin`, `where` and `release`:
 * the same words after either, what it leaves to JavaScript, and a thread that holds while another
 * puts the same frames out to the disk.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { randomOf } from './buddy-work.fixture.js';
import { FRAME_BYTES as F, FRAME_TRIMMED, frameBits } from './frame-table.js';
import { TOLD_BYTES } from './frames.js';
import { spaceOf } from './frames.fixture.js';
import { CHUNK_FRAMES, FRAME_WORDS, KIND, LENT, RESIDENT } from './frame-words.js';
import { gateOver } from './kernel-ring.fixture.js';

/** Which of the words told names the chunks' pages. */
const DIRECTORY = 4;
const [NOT_HERE, BUSY, FENCED, MOVED] = [0, -1, -2, -3];

/**
 * A space, told to the crate past its own words in the first page, its memory as long as it gets.
 *
 * @param {number} frames @param {number} ram
 */
const toldSpace = async(frames, ram)=>{
    const s = await spaceOf(frames, ram);
    while (s.space.map(0, ram * F) !== 'ok')
    {
        s.space.settle();
    }
    s.space.unmap(0, ram * F);
    s.space.settle();
    const told = F - 128;
    s.space.tell(told);
    const words = new Int32Array(s.memory.buffer);
    const out = (told + TOLD_BYTES) / 4;
    return { ...s, told: told / 4, out, words, gate: gateOver(s.memory) };
};

test('a hold is a pin of the frames that lie in a row on their pages: the same words after it and'
    + ' after its release, whatever state the frames are in', async()=>{
    const FRAMES = 24;
    const s = await toldSpace(FRAMES, 16);
    const { space, gate, told, out, words } = s;
    const bytes = new Uint8Array(s.memory.buffer);
    const random = randomOf(5);
    const seen = { whole: 0, cut: 0, none: 0, trimmed: 0 };
    for (let step = 0; step < 4000; step++)
    {
        const frame = random(FRAMES);
        const span = 1 + random(3);
        const length = Math.min(span, FRAMES - frame) * F;
        switch (random(12))
        {
            case 0: case 1: case 2: case 3: case 4: space.map(frame * F, length); break;
            case 5: space.evictNow(frame * F, length); break;
            case 6: space.trim(1 + random(3)); break;
            case 7: space.offer(frame * F, length); break;
            case 8: space.unmap(frame * F, length); break;
            // Back from the disk, and seen by the clock.
            default: space.pin(frame * F, length) === 'ok' && space.release(frame * F, length);
        }
        space.settle();
        const address = random(FRAMES * F);
        const asked = 1 + random(4 * F);
        const first = Math.floor(address / F);
        // What the frames are, read as JavaScript reads them.
        let run = 0;
        for (let at = first; at < FRAMES && at * F < address + asked; at++, run++)
        {
            const states = words[words[told + DIRECTORY] + Math.floor(at / CHUNK_FRAMES)];
            const kind = words[states * F / 4 + at % CHUNK_FRAMES * FRAME_WORDS] & KIND;
            const trimmed = (frameBits(s.table, at) & FRAME_TRIMMED) !== 0;
            seen.trimmed += trimmed ? 1 : 0;
            if (kind !== RESIDENT && kind !== LENT || trimmed
                || run > 0 && space.where(at * F) !== space.where((at - 1) * F) + F)
            {
                break;
            }
        }
        const expected = Math.min(asked, (first + run) * F - address);
        const before = bytes.slice();
        const said = `${step}: ${asked} at ${address}`;
        if (run === 0)
        {
            assert.equal(gate.gate_hold(told, address, asked, out, 1), NOT_HERE, said);
            assert.ok(Buffer.compare(before, bytes) === 0, `${said}: changed by a refusal`);
            seen.none++;
            continue;
        }
        expected === asked ? seen.whole++ : seen.cut++;
        assert.equal(space.pin(address, expected), 'ok', said);
        const place = space.where(address);
        const pinned = bytes.slice();
        space.release(address, expected);
        const released = bytes.slice();
        bytes.set(before);
        assert.equal(gate.gate_hold(told, address, asked, out, 0), expected, said);
        assert.equal(words[out] * F + words[out + 1], place, said);
        words.fill(0, out, out + 2);
        assert.ok(Buffer.compare(pinned, bytes) === 0, `${said}: held`);
        bytes.set(before);
        assert.equal(gate.gate_hold(told, address, asked, out, 1), expected, said);
        words.fill(0, out, out + 2);
        assert.ok(Buffer.compare(released, bytes) === 0, `${said}: released`);
    }
    assert.equal(s.memory.buffer.byteLength, bytes.length, 'seen whole');
    assert.ok(Object.values(seen).every(times=>times > 100), JSON.stringify(seen));
});

test('what the crate leaves to JavaScript, having changed nothing: a frame on the disk, held once'
    + ' it was pinned there; a lock held; pins moved since; a thread said gone', async()=>{
    const s = await toldSpace(8, 8);
    const { space, gate, told, out, words } = s;
    assert.equal(space.map(0, 4 * F), 'ok');
    s.write(F, 7);
    space.evictNow(F, F);
    assert.equal(gate.gate_hold(told, F, 4, out, 0), NOT_HERE, 'on the disk');
    assert.equal(space.pin(F, F), 'ok');
    assert.equal(gate.gate_hold(told, F, 4, out, 1), 4);
    assert.equal(s.memory.buffer && new Uint8Array(s.memory.buffer)[words[out] * F], 7);
    space.release(F, F);
    for (const [address, length] of [[8 * F, 1], [-1, 1], [NaN, 1], [0, 0], [6 * F, 1]])
    {
        assert.equal(gate.gate_hold(told, address, length, out, 1), NOT_HERE, `${address}`);
    }

    // The head's lock is its second word.
    const lock = words[told] + 1;
    words[lock] = 99;
    assert.equal(gate.gate_hold(told, 0, 4, out, 1), BUSY);
    assert.equal(words[lock], 99, 'whose it was');
    words[lock] = 0;
    assert.equal(space.figures().pinsNow, 0);

    // Held, and moved before it is let go of: where it went is JavaScript's to say.
    const epoch = space.epoch();
    assert.equal(gate.gate_hold(told, 0, 4, out, 0), 4);
    assert.equal(space.detach(0, F, 4 * F), 'ok');
    assert.equal(space.release(0, F, epoch), true);
    assert.equal(space.figures().pinsNow, 0);

    s.identities.gone(s.identity.id);
    assert.equal(gate.gate_hold(told, 2 * F, 4, out, 1), FENCED);
    assert.equal(words[lock], 0);
});

test('a release after the pins were moved changes nothing and says so', async()=>{
    const s = await toldSpace(8, 8);
    assert.equal(s.space.map(0, F), 'ok');
    const turn = s.out + 4;
    const epoch = s.space.epoch();
    const worker = new Worker(new URL('./kernel-space.worker.fixture.js', import.meta.url),
        { workerData: { role: 'across', memory: s.memory, told: s.told, turn } });
    const said = new Promise((resolve, reject)=>
        worker.once('message', resolve).once('error', reject));
    while (Atomics.load(s.words, turn) === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    assert.equal(s.space.detach(0, F, 4 * F), 'ok');
    // Another's pin on the frame as it is now, which is not the thread's to let go of.
    assert.equal(s.space.pin(0, F), 'ok');
    Atomics.store(s.words, turn, 2);
    Atomics.notify(s.words, turn);
    assert.equal(await said, MOVED);
    assert.equal(s.space.figures().pinsNow, 2, 'both held still');
    assert.equal(s.space.release(0, F), true);
    assert.equal(s.space.release(0, F, epoch), true);
    await worker.terminate();
});

test('a thread holds and reads frames by the crate while this one puts them out and has them back:'
    + ' each it holds is the one it asked for, and none is left pinned', async()=>{
    const FRAMES = 12;
    const s = await toldSpace(FRAMES, 8);
    const write = (/** @type {number} */ frame)=>{
        assert.equal(s.space.pin(frame * F, F), 'ok');
        s.words[s.space.where(frame * F) / 4] = frame;
        s.space.release(frame * F, F);
    };
    for (let frame = 0; frame < FRAMES; frame++)
    {
        frame >= 8 && s.space.evictNow((frame - 8) * F, F);
        assert.equal(s.space.map(frame * F, F), 'ok');
        write(frame);
    }
    // A thread of its own opening, as each thread of a run has.
    const mine = s.identities.join();
    const worker = new Worker(new URL('./kernel-space.worker.fixture.js', import.meta.url),
        { workerData: { role: 'holder', memory: s.memory, told: s.told, lockAs: mine.id,
            fence: mine.fence, count: 400_000, spread: FRAMES } });
    const end = { held: -1 };
    worker.once('message', said=>{
        end.held = said;
    });
    let out = 0;
    const random = randomOf(3);
    const until = performance.now() + 20_000;
    while (end.held === -1 && performance.now() < until)
    {
        for (let k = 0; k < 20; k++)
        {
            const frame = random(FRAMES);
            out += s.space.evictNow(random(FRAMES) * F, F);
            s.space.settle();
            s.space.fault(frame);
        }
        await new Promise(resolve=>setImmediate(resolve));
    }
    await worker.terminate();
    assert.ok(end.held > 1000 && out > 200, `${end.held} held, ${out} put out`);
    assert.equal(s.space.figures().pinsNow, 0);
    assert.equal(s.space.figures().pinned, 0);
});
