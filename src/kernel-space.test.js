/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's bytes held by the crate (`rust/src/space.rs`) against `pin`, `where` and `release`:
 * the same words after either, what it leaves to JavaScript, and a thread that holds while another
 * puts the same frames out to the disk; and a trimmed frame said used against `fault`.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { bytesPerCall } from './allocation.fixture.js';
import { randomOf } from './buddy-work.fixture.js';
import { FRAME_BYTES as F, FRAME_CLOSED, FRAME_TRIMMED, frameBits, markFrameClosed }
    from './frame-table.js';
import { TOLD_BYTES, openFrames } from './frames.js';
import { FIRST_PAGE, NULL_FRAME, SLOTS, closeTable, layoutOf, spaceOf } from './frames.fixture.js';
import { lentRun } from './frames-lent.fixture.js';
import { CHUNK_FRAMES, FRAME_WORDS, KIND, LENT, RESIDENT } from './frame-words.js';
import { fenceOf, openIdentities } from './identity.js';
import { kernelOver } from './kernel.js';
import { gateOver } from './kernel-ring.fixture.js';
import { newMemory } from './memory64.js';
import { openPages } from './pages.js';
import { openQuiet } from './quiet.js';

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
    const told = F - 256;
    s.space.tell(told);
    const words = new Int32Array(s.memory.buffer);
    const out = (told + TOLD_BYTES) / 4;
    return { ...s, told: told / 4, out, words, gate: gateOver(s.memory) };
};

/**
 * A space of a memory64 whose pages all lie past 4 GiB, its table of 8-byte entries, its page file
 * a map.
 *
 * @param {number} frames @param {number} ram
 */
const wideSpace = (frames, ram)=>{
    const first = 65536 + FIRST_PAGE;
    const count = ram + 1;
    const { memory } = newMemory({ bytes: (first + count) * F, most: (first + count) * F });
    const { identitiesAt, quietAt } = layoutOf(frames, ram);
    const identity = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 }).join();
    const pages = openPages({ memory, at: 0, first, count, identity });
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity });
    const table = new BigInt64Array(memory.buffer, 16384, frames);
    /** @type {Map<string, Uint8Array>} */
    const disk = new Map();
    const space = openFrames({ memory, table, at: 20480, nullFrame: NULL_FRAME, pages, quiet,
        pageFile: {
            evict: (name, view)=>Boolean(disk.set(name, view.slice())),
            restore: (name, view)=>{
                view.set(/** @type {Uint8Array} */ (disk.get(name)));
                return true;
            },
            drop: name=>{
                disk.delete(name);
            },
        } });
    closeTable(/** @type {any} */ (table));
    const told = F - 256;
    space.tell(told);
    return { memory, space, table, told: told / 4, out: (told + TOLD_BYTES) / 4,
        words: new Int32Array(memory.buffer), gate: gateOver(memory),
        // The low pages' words and the frames' own: what lies between was never written.
        parts: [new Uint8Array(memory.buffer, 0, 2 * F),
            new Uint8Array(memory.buffer, first * F, count * F)] };
};

/**
 * Random work on a space of `FRAMES` frames, each step's hold the same as JavaScript's pin of what
 * lies in a row there.
 *
 * @param {{ space: import('./frames.js').Frames, table: import('./frame-table.js').FrameTable,
 *     words: Int32Array, gate: import('./kernel-ring.fixture.js').Gate, told: number,
 *     out: number }} s
 * @param {Uint8Array[]} parts  the memory that is compared @param {number} FRAMES
 * @param {number} steps @param {(frame: number) => void} [also]  a step of a space's own
 */
const held = (s, parts, FRAMES, steps, also = ()=>{})=>{
    const { space, gate, told, out, words } = s;
    const copy = ()=>parts.map(part=>part.slice());
    const back = (/** @type {Uint8Array[]} */ was)=>parts.forEach((part, k)=>part.set(was[k]));
    const same = (/** @type {Uint8Array[]} */ was)=>parts.every((part, k)=>
        Buffer.compare(part, was[k]) === 0);
    const random = randomOf(5);
    const seen = { whole: 0, cut: 0, none: 0, trimmed: 0, lent: 0 };
    for (let step = 0; step < steps; step++)
    {
        also(random(FRAMES));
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
            seen.lent += kind === LENT ? 1 : 0;
            if (kind !== RESIDENT && kind !== LENT || trimmed
                || run > 0 && space.where(at * F) !== space.where((at - 1) * F) + F)
            {
                break;
            }
        }
        const expected = Math.min(asked, (first + run) * F - address);
        const before = copy();
        const said = `${step}: ${asked} at ${address}`;
        if (run === 0)
        {
            assert.equal(gate.gate_hold(told, address, asked, out, 1), NOT_HERE, said);
            assert.ok(same(before), `${said}: changed by a refusal`);
            seen.none++;
            continue;
        }
        expected === asked ? seen.whole++ : seen.cut++;
        assert.equal(space.pin(address, expected), 'ok', said);
        const place = space.where(address);
        const pinned = copy();
        space.release(address, expected);
        const released = copy();
        back(before);
        assert.equal(gate.gate_hold(told, address, asked, out, 0), expected, said);
        assert.equal(words[out] * F + words[out + 1], place, said);
        words.fill(0, out, out + 2);
        assert.ok(same(pinned), `${said}: held`);
        back(before);
        assert.equal(gate.gate_hold(told, address, asked, out, 1), expected, said);
        words.fill(0, out, out + 2);
        assert.ok(same(released), `${said}: released`);
    }
    return seen;
};

const SAME = 'a hold is a pin of the frames that lie in a row on their pages: the same words after'
    + ' it and after its release, ';

test(`${SAME}whatever state the frames are in`, async()=>{
    const s = await toldSpace(24, 16);
    const bytes = new Uint8Array(s.memory.buffer);
    const { lent, ...seen } = held(s, [bytes], 24, 4000);
    assert.equal(s.memory.buffer.byteLength, bytes.length, 'seen whole');
    assert.ok(lent === 0 && Object.values(seen).every(times=>times > 100), JSON.stringify(seen));
});

test(`${SAME}past 4 GiB of a memory64, by a table of 8-byte entries`, t=>{
    /** @type {ReturnType<typeof wideSpace>} */
    let s;
    try
    {
        s = wideSpace(24, 16);
    }
    catch (e){
        t.skip(String(e));
        return;
    }
    const { lent, ...seen } = held(s, s.parts, 24, 4000);
    assert.ok(lent === 0 && Object.values(seen).every(times=>times > 100), JSON.stringify(seen));
    assert.ok(s.words.length * 4 > 2 ** 32);
});

test(`${SAME}where they are lent from a body of the cache`, async()=>{
    const r = await lentRun({ frames: 24, ram: 64, budget: 4 << 20 });
    const [{ space, table, read }] = r.spaces;
    r.putFile('file', 12 * F);
    assert.equal(space.source(0, 12 * F, r.fileOf('file', 0).source), 'ok');
    assert.equal(space.map(12 * F, 12 * F), 'ok');
    const told = F - 256;
    space.tell(told);
    const bytes = new Uint8Array(r.memory.buffer);
    const s = { space, table, told: told / 4, out: (told + TOLD_BYTES) / 4,
        words: new Int32Array(r.memory.buffer), gate: gateOver(r.memory) };
    // Lent again as they are read, after the work let go of them.
    const { lent } = held(s, [bytes], 24, 1500, frame=>{
        if (frame < 12)
        {
            space.source(frame * F, F, r.fileOf('file', 0).source);
            read(frame * F);
        }
    });
    assert.equal(r.memory.buffer.byteLength, bytes.length, 'seen whole');
    assert.ok(lent > 300, `${lent} lent`);
});

/**
 * Random work on a space, each frame the clock trimmed said used by either side: the same words.
 *
 * @param {{ space: import('./frames.js').Frames, table: import('./frame-table.js').FrameTable,
 *     gate: import('./kernel-ring.fixture.js').Gate, told: number }} s
 * @param {Uint8Array[]} parts  the memory that is compared @param {number} FRAMES
 * @param {number} steps @param {(first: number, count: number) => void} [also]  work of its own
 */
const touched = ({ space, table, gate, told }, parts, FRAMES, steps, also = ()=>{})=>{
    const copy = ()=>parts.map(part=>part.slice());
    const same = (/** @type {Uint8Array[]} */ was)=>parts.every((part, k)=>
        Buffer.compare(part, was[k]) === 0);
    const random = randomOf(9);
    const seen = { used: 0, closed: 0, left: 0 };
    for (let step = 0; step < steps; step++)
    {
        const first = random(FRAMES);
        const count = Math.min(1 + random(3), FRAMES - first);
        switch (random(9))
        {
            case 0: case 1: space.map(first * F, count * F); break;
            case 2: case 3: case 4: space.trim(1 + random(6)); break;
            case 5: case 6:
                space.locked(()=>markFrameClosed(table, NULL_FRAME, first, random(3) > 0));
                break;
            case 7: space.unmap(first * F, count * F); break;
            default: also(first, count);
        }
        space.settle();
        for (let frame = 0; frame < FRAMES; frame++)
        {
            const bits = frameBits(table, frame);
            const before = copy();
            const said = gate.gate_touch(told, frame * F + random(F));
            if ((bits & FRAME_TRIMMED) === 0)
            {
                assert.equal(said, NOT_HERE);
                assert.ok(same(before), `${step}: ${frame} changed by a refusal`);
                seen.left++;
                continue;
            }
            assert.equal(said, 1, `${step}: ${frame}`);
            const after = copy();
            parts.forEach((part, k)=>part.set(before[k]));
            assert.equal(space.fault(frame), 'ok');
            assert.ok(same(after), `${step}: ${frame}, of bits ${bits}`);
            (bits & FRAME_CLOSED) === 0 ? seen.used++ : seen.closed++;
        }
    }
    return seen;
};

/**
 * Random work on a space, and ranges of it pinned and let go of by either side: the same words, or
 * nothing changed where the crate leaves it to JavaScript.
 *
 * @param {{ space: import('./frames.js').Frames, table: import('./frame-table.js').FrameTable,
 *     memory: WebAssembly.Memory, told: number }} s
 * @param {Uint8Array[]} parts  the memory that is compared @param {number} FRAMES
 */
const pinned = ({ space, table, memory, told }, parts, FRAMES)=>{
    const kernel = /** @type {import('./kernel.js').Kernel} */ (kernelOver(memory));
    const copy = ()=>parts.map(part=>part.slice());
    const same = (/** @type {Uint8Array[]} */ was)=>parts.every((part, k)=>
        Buffer.compare(part, was[k]) === 0);
    const back = (/** @type {Uint8Array[]} */ was)=>parts.forEach((part, k)=>part.set(was[k]));
    const random = randomOf(11);
    const seen = { held: 0, left: 0 };
    for (let step = 0; step < 2500; step++)
    {
        const first = random(FRAMES);
        const count = Math.min(1 + random(3), FRAMES - first);
        switch (random(8))
        {
            case 0: case 1: case 2: case 3: space.map(first * F, count * F); break;
            case 4: space.trim(1 + random(2)); break;
            case 5: space.evictNow(first * F, F); break;
            case 6: space.unmap(first * F, F); break;
            default: space.offer(first * F, F);
        }
        space.settle();
        const from = random(FRAMES);
        const many = Math.min(1 + random(3), FRAMES - from);
        const before = copy();
        const epoch = space.epoch();
        if (kernel.space_pin(told, from, many) !== 1)
        {
            assert.ok(same(before), `${step}: changed by a refusal`);
            const trimmed = Array.from({ length: many }, (_, k)=>frameBits(table, from + k))
                .some(bits=>(bits & FRAME_TRIMMED) !== 0);
            // What is on its page and was used is never left: a pin here would change no more.
            if (!trimmed && space.pin(from * F, many * F) === 'ok')
            {
                space.release(from * F, many * F);
            }
            assert.equal(kernel.space_unpin(told, from, many, epoch), 0, 'none held');
            seen.left++;
            continue;
        }
        const pins = copy();
        back(before);
        assert.equal(space.pin(from * F, many * F), 'ok');
        assert.ok(same(pins), `${step}: ${many} from ${from} held`);
        assert.equal(space.release(from * F, many * F), true);
        const after = copy();
        back(pins);
        assert.equal(kernel.space_unpin(told, from, many, epoch + 1), 0, 'of another epoch');
        assert.ok(same(pins));
        assert.equal(kernel.space_unpin(told, from, many, epoch), 1);
        assert.ok(same(after), `${step}: let go of`);
        seen.held++;
    }
    return seen;
};

test('a range pinned and let go of by the crate is as by JavaScript: the same words', async t=>{
    const s = await toldSpace(24, 16);
    const narrow = pinned(s, [new Uint8Array(s.memory.buffer)], 24);
    assert.ok(narrow.held > 200 && narrow.left > 200, JSON.stringify(narrow));
    /** @type {ReturnType<typeof wideSpace>} */
    let w;
    try
    {
        w = wideSpace(24, 16);
    }
    catch (e){
        t.diagnostic(String(e));
        return;
    }
    const wide = pinned(w, w.parts, 24);
    assert.ok(wide.held > 200 && wide.left > 200, JSON.stringify(wide));
});

test('an opening that pins by the crate pins what it has not on its page too, and makes nothing',
    async()=>{
        const s = await toldSpace(8, 8);
        const { space } = s;
        space.pinByCrate(s.told * 4);
        assert.equal(space.map(0, 4 * F), 'ok');
        s.write(F, 7);
        space.evictNow(F, F);
        assert.equal(space.pin(0, 3 * F), 'ok', 'one of them on the disk');
        assert.equal(space.figures().pinsNow, 3);
        assert.equal(new Uint8Array(s.memory.buffer)[space.where(F)], 7);
        // Moved since: let go of where it went.
        const epoch = space.epoch();
        assert.equal(space.detach(0, F, 5 * F), 'ok');
        assert.equal(space.release(0, 3 * F, epoch), true);
        assert.equal(space.figures().pinsNow, 0);
        assert.equal(space.release(F, F), false, 'held by nobody');
        assert.equal(space.figures().badReleases, 1);
        const body = ()=>{
            space.pin(F, 2 * F);
            space.release(F, 2 * F);
            return undefined;
        };
        for (let call = 0; call < 20_000; call++)
        {
            body();
        }
        const bytes = await bytesPerCall(body, { calls: 4000 });
        assert.ok(bytes < 1, `${bytes.toFixed(2)} bytes a pin and its release`);
        assert.equal(space.audit().wrong, 0);
    });

const TOUCHED = 'a trimmed frame said used by the crate is as one faulted: the same words after, ';

test(`${TOUCHED}by a table of 4-byte entries, a page of it closed or none`, async()=>{
    const s = await toldSpace(24, 16);
    const seen = touched(s, [new Uint8Array(s.memory.buffer)], 24, 600, (first, count)=>
        void s.space.evictNow(first * F, count * F));
    assert.ok(Object.values(seen).every(times=>times > 50), JSON.stringify(seen));
});

test(`${TOUCHED}past 4 GiB of a memory64, by a table of 8-byte entries`, t=>{
    /** @type {ReturnType<typeof wideSpace>} */
    let s;
    try
    {
        s = wideSpace(24, 16);
    }
    catch (e){
        t.skip(String(e));
        return;
    }
    const seen = touched(s, s.parts, 24, 600, (first, count)=>
        void s.space.evictNow(first * F, count * F));
    assert.ok(Object.values(seen).every(times=>times > 50), JSON.stringify(seen));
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
            fence: fenceOf(mine), stop: s.out + 4, spread: FRAMES } });
    const end = { held: -1 };
    worker.once('message', said=>{
        end.held = said;
    });
    let out = 0;
    const random = randomOf(3);
    const until = performance.now() + 20_000;
    while (end.held === -1 && performance.now() < until)
    {
        // It holds till enough was put out under it, however the cores are shared.
        out >= 500 && Atomics.store(s.words, s.out + 4, 1);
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
    assert.ok(end.held > 1000 && out >= 500, `${end.held} held, ${out} put out`);
    assert.equal(s.space.figures().pinsNow, 0);
    assert.equal(s.space.figures().pinned, 0);
});

test('a section is entered and left by the crate as by `enter` and `leave`, the same words after,'
    + ' and what it refuses is theirs to say', async()=>{
    const s = await toldSpace(4, 4);
    const { quiet, gate, told } = s;
    const words = new Int32Array(s.memory.buffer, quiet.at, quiet.bytes / 4);
    const slot = quiet.join();
    for (let n = 0; n < 6; n++)
    {
        // Tickets between: each entry says the era it is made at.
        n % 2 === 1 && quiet.ticket();
        quiet.enter(slot);
        const inside = words.slice();
        quiet.leave(slot);
        const outside = words.slice();
        assert.equal(gate.gate_section(told, 1), 1);
        assert.deepEqual(words, inside);
        const ticket = quiet.ticket();
        assert.equal(quiet.passed(ticket), false, 'one inside holds a ticket back');
        assert.equal(gate.gate_section(told, 1), NOT_HERE, 'entered twice');
        assert.throws(()=>quiet.enter(slot), /entered twice/);
        assert.equal(gate.gate_section(told, 0), 1);
        assert.deepEqual(words.subarray(1), outside.subarray(1));
        assert.equal(quiet.passed(ticket), true);
        assert.equal(gate.gate_section(told, 0), NOT_HERE, 'left twice');
        assert.throws(()=>quiet.leave(slot), /it was not in/);
    }
    quiet.part(slot);
    assert.equal(gate.gate_section(told, 1), NOT_HERE, 'not joined');
    quiet.join();
    // Said gone inside: neither way changes a word, and `leave` lets it out.
    assert.equal(gate.gate_section(told, 1), 1);
    const fence = s.words[told + 9];
    s.words[fence]++;
    const before = words.slice();
    assert.equal(gate.gate_section(told, 0), FENCED);
    assert.deepEqual(words, before);
    s.words[fence]--;
    assert.equal(gate.gate_section(told, 0), 1);
    s.words[fence]++;
    assert.equal(gate.gate_section(told, 1), FENCED);
    s.words[fence]--;
});
