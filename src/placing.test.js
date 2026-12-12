/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * The keeper's placing against a plain model held here: seeded random work
 * (put, reserve and commit or let go, hold and let go, drop, release an
 * owner, raise, time passing) with body sizes in the shares a real run asked
 * for, on a keeper with room to spare and on a cramped one. After each step
 * everything a caller sees is checked: each body read is byte for byte the
 * one written, an only copy is never lost, memory held and reservations
 * being written are never written over by another body, and the figures say
 * exactly what each block placed costs.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { GRAIN, UNIT } from './buddy.js';
import { cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { PLACE_WORDS, P_ID, reserveFlags } from './shared.js';

const KIB = 1024;
const SEGMENT = 256 * KIB;

/**
 * Body sizes as core's cache was asked for them: the reserves of the Doom 3
 * demo's first map, 600 s with no GPU (its bundle's sha256 e226dcd7), by
 * the power of two a length is at most: [that bound, translations and
 * glyphs of a length between it and half of it, texels of a length of it].
 * A bundle's blocks, a sound's table and the scratches, a few bodies of
 * whole pages each, are left out.
 *
 * @type {[number, number, number][]}
 */
const SIZES = [
    [512, 6, 0], [1 * KIB, 617, 0], [2 * KIB, 1114, 0], [4 * KIB, 1141, 930], [8 * KIB, 1794, 796],
    [16 * KIB, 1650, 715], [32 * KIB, 1050, 489], [64 * KIB, 347, 434], [128 * KIB, 69, 146],
    [256 * KIB, 0, 194],
];

/** @param {() => number} random */
const sizeOf = random=>{
    let pick = random() * SIZES.reduce((sum, [, some, texels])=>sum + some + texels, 0);
    for (const [bound, some, texels] of SIZES)
    {
        if (pick < some)
        {
            return bound / 2 + 1 + Math.floor(random() * (bound / 2));
        }
        if (pick < some + texels)
        {
            return bound;
        }
        pick -= some + texels;
    }
    return 1;
};

/**
 * What a body of `length` takes in memory: its length rounded to a grain, or
 * to a page past a quarter of a segment (a segment of its own).
 *
 * @param {number} length
 */
const placedOf = length=>(length > SEGMENT / 4 ? Math.ceil(length / UNIT) * UNIT
    : Math.ceil(length / GRAIN) * GRAIN);

/** @param {number} length @param {number} seed */
const patternOf = (length, seed)=>Uint8Array.from({ length }, (_, i)=>(i * 7 + seed * 13
    + (i >>> 8)) & 255);

/**
 * @param {number} seed @param {number} budget @param {number} steps
 */
async function work(seed, budget, steps){
    let state = (seed * 2654435761) >>> 0;
    const random = ()=>(state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const pick = (/** @type {any[]} */ list)=>list[Math.floor(random() * list.length)];
    const { keeper, reader, step } = await cacheOf({ budget, segmentBytes: SEGMENT,
        disk: memoryDisk(),
        coldAfterMs: 100, goneAfterMs: 1000, abandonAfterMs: 1e9 });
    const owners = ['a/', 'b/', 'c/'];
    const names = owners.flatMap(owner=>Array.from({ length: 24 }, (_, i)=>`${owner}${i}`));
    /**
     * Bodies committed: what they hold, whether the only copy, and whether
     * it may lie in a segment of its own though short (`mayOwn`: written over
     * a body of one where no room was had elsewhere, rounded to a page).
     * @type {Map<string, { bytes: Uint8Array, only: boolean, mayOwn?: boolean }>}
     */
    const bodies = new Map();
    /** Reservations being written, and memory held: the view and what was written into it. @type {Map<string, { view: Uint8Array, bytes: Uint8Array, only: boolean, mayOwn?: boolean }>} */
    const writing = new Map();
    /** @type {Map<string, { view: Uint8Array, bytes: Uint8Array }>} */
    const held = new Map();
    /**
     * Rooms let go of by their writer or holder: placed until the keeper's
     * next reserve gives them back (`H_LET_GO`). @type {number[]}
     */
    let letGo = [];
    const seen = { refused: 0, lost: 0, cold: 0, unraised: 0, placed: 0 };
    let serial = 0;

    /**
     * Whether `length` written over `name`'s body may lie in that body's
     * segment of its own.
     *
     * @param {string} name @param {number} length
     */
    const overOwn = (name, length)=>{
        const before = bodies.get(name);
        return length <= SEGMENT / 4 && before !== undefined
            && (before.bytes.length > SEGMENT / 4 || before.mayOwn === true);
    };
    /** What lying in a segment of its own costs a short body more. @param {number} length */
    const ownMore = length=>Math.ceil(length / UNIT) * UNIT - placedOf(length);

    const check = (/** @type {string} */ where)=>{
        for (const [name, one] of [...writing, ...held])
        {
            assert.deepEqual(one.view, one.bytes, `${where}: ${name}'s room was written over`);
        }
        let rounding = 0;
        for (const [name, { bytes, only }] of bodies)
        {
            const hot = reader.look(name) === 'hot';
            seen.cold += hot ? 0 : 1;
            // Raised by the keeper once, as it can now: a read that waits for a body this
            // tick's look passed over waits for the keeper's next tick, which this
            // test's clock gives only at a step.
            const place = new Int32Array(PLACE_WORDS);
            if (!hot && !keeper.raise(name, place) && place[P_ID] < 0)
            {
                // No room to raise it into now, and said: still on the disk.
                assert.equal(reader.look(name), 'cold', `${where}: ${name} refused`);
                seen.unraised++;
                continue;
            }
            const read = reader.with(name, body=>body.slice());
            if (read === undefined)
            {
                // A body that can be made again may go; an only copy never.
                assert.equal(only, false, `${where}: the only copy ${name} was lost`);
                bodies.delete(name);
                seen.lost++;
                continue;
            }
            assert.deepEqual(read, bytes, `${where}: ${name} reads as written`);
        }
        // Each raised for its read may have cooled another: weighed once all are read.
        /** What a short body in a segment of its own may add, each. @type {number[]} */
        const maybe = [];
        for (const [name, { bytes, mayOwn }] of bodies)
        {
            if (reader.look(name) === 'hot')
            {
                rounding += placedOf(bytes.length) - bytes.length;
                if (mayOwn)
                {
                    maybe.push(ownMore(bytes.length));
                }
            }
        }
        for (const { bytes, mayOwn } of writing.values())
        {
            rounding += placedOf(bytes.length) - bytes.length;
            if (mayOwn)
            {
                maybe.push(ownMore(bytes.length));
            }
        }
        for (const { bytes } of held.values())
        {
            rounding += placedOf(bytes.length) - bytes.length;
        }
        const figures = keeper.figures();
        // A room let go of is placed until given back, which forming a block
        // for a body raised may do: those still placed are some of them.
        const extra = [figures.roundingBytes - rounding,
            figures.placedBytes - figures.roundingBytes - figures.hotBytes];
        const sums = maybe.reduce((all, more)=>all.flatMap(([r, l])=>[[r, l], [r + more, l]]),
            letGo.reduce((all, length)=>all.flatMap(([r, l])=>[[r, l],
                [r + placedOf(length) - length, l + length]]), [[0, 0]]));
        assert.ok(sums.some(([r, l])=>r === extra[0] && l === extra[1]),
            `${where}: every block placed is a body's in memory or a room let go of, of its length`
            + ` and its rounding (${extra} over ${letGo})`);
        assert.ok(figures.segmentBytes <= budget, `${where}: within the budget`);
        seen.placed = Math.max(seen.placed, figures.placedBytes);
    };

    for (let at = 0; at < steps; at++)
    {
        const op = random();
        const name = pick(names);
        const busy = writing.has(name);
        const where = `seed ${seed}, step ${at}`;
        if (op < 0.35 && !busy)
        {
            const bytes = patternOf(sizeOf(random), ++serial);
            const only = random() < 0.3;
            letGo = [];
            const mayOwn = overOwn(name, bytes.length);
            if (reader.put(name, bytes, reserveFlags({ onlyCopy: only })))
            {
                bodies.set(name, { bytes, only, mayOwn });
            }
            else
            {
                seen.refused++;
            }
        }
        else if (op < 0.45 && !busy)
        {
            const bytes = patternOf(sizeOf(random), ++serial);
            const only = random() < 0.3;
            letGo = [];
            const mayOwn = overOwn(name, bytes.length);
            const view = reader.reserve(name, bytes.length, reserveFlags({ onlyCopy: only }));
            if (view !== null)
            {
                // The name's body before is not its body any more.
                bodies.delete(name);
                view.set(bytes);
                writing.set(name, { view, bytes, only, mayOwn });
            }
            else
            {
                seen.refused++;
            }
        }
        else if (op < 0.55 && writing.size > 0)
        {
            const [one, { bytes, only, mayOwn }] = pick([...writing]);
            writing.delete(one);
            if (random() < 0.75)
            {
                assert.equal(reader.commit(one), true, `${where}: ${one} committed`);
                bodies.set(one, { bytes, only, mayOwn });
            }
            else
            {
                reader.abandon(one);
                letGo.push(bytes.length);
            }
        }
        else if (op < 0.63)
        {
            const one = `held/${Math.floor(random() * 8)}`;
            if (held.has(one))
            {
                reader.abandon(one);
                letGo.push(/** @type {{ bytes: Uint8Array }} */ (held.get(one)).bytes.length);
                held.delete(one);
            }
            else
            {
                const bytes = patternOf(sizeOf(random), ++serial);
                letGo = [];
                const view = reader.hold(one, bytes.length);
                if (view !== null)
                {
                    view.set(bytes);
                    held.set(one, { view, bytes });
                }
                else
                {
                    seen.refused++;
                }
            }
        }
        else if (op < 0.70 && !busy)
        {
            reader.drop(name);
            bodies.delete(name);
        }
        else if (op < 0.73)
        {
            const owner = pick(owners);
            if (![...writing.keys()].some(one=>one.startsWith(owner)))
            {
                keeper.release(owner);
                for (const one of [...bodies.keys()].filter(key=>key.startsWith(owner)))
                {
                    bodies.delete(one);
                }
            }
        }
        else if (op < 0.80)
        {
            keeper.raise(name);
        }
        else
        {
            // The sweep gives rooms let go of back too.
            letGo = [];
            step(Math.floor(random() * 300));
        }
        check(where);
    }
    // Everything let go: every block is whole again and every segment but the spare goes.
    for (const one of writing.keys())
    {
        reader.abandon(one);
    }
    for (const one of held.keys())
    {
        reader.abandon(one);
    }
    for (const owner of owners)
    {
        keeper.release(owner);
    }
    step(1e6);
    step(1e6);
    const figures = keeper.figures();
    assert.deepEqual([figures.placedBytes, figures.roundingBytes, figures.hotBytes], [0, 0, 0],
        `seed ${seed}: nothing placed once everything went`);
    assert.ok(figures.segmentBytes <= SEGMENT, `seed ${seed}: the spare segment alone is kept`);
    return seen;
}

// Eight seeds each, four a test: a test of eight took 5 s here, past 30 on a slow machine.
for (const seeds of [[1, 2, 3, 4], [5, 6, 7, 8]])
{
    test(`bodies of a real run's sizes are placed, read and let go as the plain model says, with`
        + ` room to spare: seeds ${seeds.join(', ')}`, async()=>{
        for (const seed of seeds)
        {
            const seen = await work(seed, 64 * SEGMENT, 1200);
            assert.equal(seen.refused, 0, `seed ${seed}: a roomy keeper refuses nothing`);
        }
    });

    test(`bodies of a real run's sizes are placed, cooled, raised and let go as the plain model`
        + ` says, cramped: seeds ${seeds.join(', ')}`, async()=>{
        let cold = 0;
        for (const seed of seeds)
        {
            cold += (await work(seed, 4 * SEGMENT, 1200)).cold;
        }
        assert.ok(cold > 0, 'room was found by cooling');
    });
}
