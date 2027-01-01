/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Random work for a buddy: the same for the same seed, whichever side does it. */

import { GRAIN, UNIT } from './buddy.js';

/** @param {number} seed */
export const randomOf = seed=>{
    let state = seed * 2654435761 >>> 0;
    return (/** @type {number} */ below)=>{
        state = (state * 1103515245 + 12345) >>> 0;
        return Math.floor(state / 2 ** 32 * below);
    };
};

/**
 * Steps without end: each yields what the buddy answered to it. What is held as it is left off is
 * given back by `finish`, or stays for the next work's.
 *
 * @param {import('./buddy.js').Buddy} buddy @param {number} size @param {number} seed
 * @returns {Generator<any[], never, void>}
 */
export function* randomWork(buddy, size, seed){
    const random = randomOf(seed);
    /** @type {{ offset: number, length: number }[]} */
    const held = [];
    /** @type {number[]} */
    const away = [];
    /** A span of one grain to the whole segment, and a place on a multiple of it. */
    const spanAt = ()=>{
        const span = Math.min(size, GRAIN << random(12));
        return { span, from: random(size / span) * span };
    };
    for (;;)
    {
        const one = held[random(held.length)];
        const { span, from } = spanAt();
        const length = 1 + Math.floor((random(1000) / 1000) ** 3 * size * 1.1);
        const below = random(3) === 0 ? random(size / GRAIN + 1) * GRAIN : size;
        switch (random(14))
        {
            case 0: case 1: case 2: {
                const offset = buddy.place(length, below, random(1000));
                offset >= 0 && held.push({ offset, length });
                yield ['place', length, below, offset];
                break;
            }
            case 3: {
                const placed = buddy.placeAt(from, length, 5);
                placed && held.push({ offset: from, length });
                yield ['placeAt', from, length, placed];
                break;
            }
            case 4: {
                const offset = buddy.placeInHole(length, span, below, from, from + span);
                offset >= 0 && held.push({ offset, length });
                yield ['placeInHole', length, span, below, offset];
                break;
            }
            case 5: case 6: case 7: case 8:
                if (one)
                {
                    held.splice(held.indexOf(one), 1);
                    buddy.give(one.offset, one.length);
                }
                yield ['give', one?.offset];
                break;
            case 9: {
                const wanted = one ? one.length + random(4 * GRAIN) : 0;
                const was = one ? buddy.lengthOf(one.offset) : 0;
                const grew = one ? buddy.grow(one.offset, wanted, below) : false;
                if (one && grew)
                {
                    // It is counted by the grains it took.
                    one.length += buddy.lengthOf(one.offset) - was;
                }
                yield ['grow', one?.offset, wanted, grew];
                break;
            }
            case 10: {
                const offset = random(2) === 0 ? buddy.withdraw(span, below)
                    : buddy.withdrawAt(from, span) ? from : -1;
                offset >= 0 && away.push(offset);
                yield ['withdraw', span, below, from, offset];
                break;
            }
            case 11: {
                const back = away.splice(random(away.length), 1)[0];
                back !== undefined && buddy.restore(back);
                yield ['restore', back];
                break;
            }
            case 12: {
                const holes = new Int32Array(Math.ceil(size / span));
                yield ['figures', buddy.used(), buddy.wasted(), buddy.empty(), buddy.end(),
                    buddy.largest(below), buddy.freeSpans(span, below),
                    buddy.holesIn(span, below, holes), [...holes], buddy.freed(span)];
                random(4) === 0 && buddy.weighed();
                break;
            }
            default: {
                /** @type {number[][]} */
                const bodies = [];
                buddy.bodies((offset, owner)=>bodies.push([offset, owner]));
                one && buddy.own(one.offset, random(1000));
                yield ['looks', buddy.ownersWithin(from, span), buddy.bare(from, span),
                    buddy.away(from), buddy.holds(from), bodies,
                    buddy.formable(length, Math.min(size, UNIT), below, from),
                    one && buddy.ownerOf(one.offset), one && buddy.lengthOf(one.offset)];
            }
        }
    }
}
