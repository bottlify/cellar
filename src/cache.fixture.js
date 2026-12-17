/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A cache in one thread for the tests: a keeper and a reader beside it, the
 * keeper's clock stepped by hand.
 */

import { openKeeper } from './keeper.js';
import { createReader } from './reader.js';
import { PLACE_WORDS, P_ID, P_MARK, P_OFFSET, P_SEGMENT, viewIndex, wordPlace } from './shared.js';
import { OVER_HOST_MEMORY, hostMemory } from './memory.fixture.js';

const KIB = 1024;

/**
 * A reserve as a test reads it: the place granted as an object, or null where
 * room was refused. `calls` is a keeper or a remote keeper's calls.
 *
 * @param {Pick<import('./reader.js').KeeperCalls, 'reserve'>} calls
 * @param {string} name @param {number} length @param {number} [flags]
 * @returns {{ id: number, segment: number, offset: number, mark: number } | null}
 */
export function placeOf(calls, name, length, flags = 0){
    const place = new Int32Array(PLACE_WORDS);
    return calls.reserve(name, length, flags, place) ? { id: place[P_ID],
        segment: place[P_SEGMENT], offset: wordPlace(place[P_OFFSET]), mark: place[P_MARK] } : null;
}

/**
 * The keeper's own memory beside its segments (`controlBytes`, as the account
 * charges it: its kind `control`) as a cache of
 * these options holds it once `work` has run in it: what an account a test
 * sizes by hand holds of its limit beside the bodies, charged as `control`.
 * It grows with the segments made (each one's room list), so it is read
 * after the same work the test does.
 *
 * @param {Partial<import('./keeper.js').KeeperOptions>} [options]
 * @param {(cache: Awaited<ReturnType<typeof cacheOf>>) => void} [work]
 */
export async function controlOf(options = {}, work = ()=>{}){
    const cache = await cacheOf({ budget: 256 * KIB, ...options });
    work(cache);
    // As the account holds it: in its units, past the bytes themselves.
    return cache.keeper.figures().account.kinds.control.bytes;
}

/**
 * A keeper as a test opens it: over a host's memory where the run is
 * (`OVER_HOST_MEMORY`) and the test gives none.
 *
 * @param {import('./keeper.js').KeeperOptions} options
 */
export const openTestKeeper = options=>openKeeper(OVER_HOST_MEMORY && options.memory === undefined
    ? { ...options, memory: hostMemory() } : options);

/**
 * `name`'s body read as another thread's reader reads it: counted into its
 * record in the shared index, by no reader of this thread, until the function
 * answered is called.
 *
 * @param {{ shared: any }} keeper @param {string} name @returns {() => void}
 */
export function readElsewhere(keeper, name){
    const index = viewIndex(keeper.shared);
    const id = index.find(name);
    if (id < 0 || !index.enter(id))
    {
        throw new Error(`cache fixture: ${name} is not hot to read`);
    }
    let left = false;
    return ()=>{
        if (!left)
        {
            left = true;
            index.leave(id);
        }
    };
}

/** @param {Partial<import('./keeper.js').KeeperOptions>} [options] */
export async function cacheOf(options = {}){
    let clock = 0;
    const keeper = await openTestKeeper({
        budget: 256 * KIB, segmentBytes: 64 * KIB, coldAfterMs: 100, goneAfterMs: 1000,
        releaseAfterMs: 50, now: ()=>clock,
        ...options,
    });
    const reader = createReader({
        shared: keeper.shared,
        keeper: keeper.calls,
    });
    // The first pack opens behind a promise, as on OPFS.
    await new Promise(resolve=>setTimeout(resolve, 0));
    return {
        keeper, reader,
        /** @param {number} ms */
        step(ms){
            clock += ms;
            keeper.sweep();
        },
        /** The clock moves and no sweep runs: a keeper whose last sweep was long ago. @param {number} ms */
        wait(ms){
            clock += ms;
        },
    };
}

/** @param {number} length @param {number} seed */
export const bodyOf = (length, seed)=>Uint8Array.from({ length }, (_, i)=>(i * 31 + seed) & 255);
