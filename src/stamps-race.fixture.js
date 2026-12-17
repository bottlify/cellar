/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The stamps' race (`ordering.cases.fixture.js`, its stamps case): markers
 * mark ranges of the same few pages by seeds while one thread takes, and no
 * mark is lost. Each marker, after a mark, records for each page it touched
 * the take the taker had begun when the mark began; a mark that began once
 * take `k` had begun and was done before take `j` began must be listed by a
 * take from `k` to `j`, which the taker checks after every take. A race shows
 * something only where marks met takes: the taker counts the marks it found
 * begun during the take before (`met`), and the case asks for many.
 *
 * The matched control is the same race over stamps written by hand with
 * neither the clock looked at again nor a word raised (`bareStamps`): it loses
 * marks on any machine, as the stamps' mutants must.
 */

import { openStampsTable } from './stamps.js';

/** The pages the race marks: four blocks, so marks meet on pages and on blocks. */
export const RACE_PAGES = 64;

/**
 * Stamps over `RACE_PAGES` pages written by hand, the shape with nothing that
 * keeps a mark: a mark loads the clock and stores it into each page and block
 * it touches, and does not look at the clock again; a take moves the clock and
 * lists what is at or past its last look. Its words: the clock, the blocks', the
 * pages'.
 *
 * @param {SharedArrayBuffer} buffer
 */
export const bareStamps = buffer=>{
    const words = new Int32Array(buffer);
    const BLOCKS = 1;
    const PAGES = BLOCKS + RACE_PAGES / 16;
    return {
        /** @param {number} address @param {number} length */
        mark(address, length){
            const stamp = Atomics.load(words, 0);
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                Atomics.store(words, PAGES + page, stamp);
                Atomics.store(words, BLOCKS + (page >>> 4), stamp);
            }
        },
        watch(){
            let since = Atomics.load(words, 0);
            return {
                /** @param {Uint32Array} into */
                take(into){
                    const was = Atomics.add(words, 0, 1);
                    let n = 0;
                    for (let block = 0; block < RACE_PAGES / 16; block++)
                    {
                        if (((Atomics.load(words, BLOCKS + block) - since) | 0) >= 0)
                        {
                            for (let page = block * 16; page < block * 16 + 16; page++)
                            {
                                if (((Atomics.load(words, PAGES + page) - since) | 0) >= 0)
                                {
                                    into[n++] = page;
                                }
                            }
                        }
                    }
                    since = was + 1;
                    return n;
                },
            };
        },
    };
};

/**
 * The race's memory: the stamps (`stamps`, from `createStampsTable`) or the bare shape's
 * buffer (`bare`), the take the taker has begun, and each page's take its last mark
 * done began in.
 *
 * @typedef {{ stamps?: import('./stamps.js').StampsMemory, bare?: SharedArrayBuffer,
 *     takes: SharedArrayBuffer, started: SharedArrayBuffer }} RaceMemory
 */

/**
 * The race's memory over stamps (none: over the bare shape), every page not marked yet.
 *
 * @param {import('./stamps.js').StampsMemory} [stamps] @returns {RaceMemory}
 */
export const raceMemory = stamps=>{
    const started = new SharedArrayBuffer(4 * RACE_PAGES);
    new Int32Array(started).fill(-1);
    return { stamps, bare: stamps === undefined ? new SharedArrayBuffer(4 * (1 + RACE_PAGES
        + RACE_PAGES / 16)) : undefined, takes: new SharedArrayBuffer(4), started };
};

/** The stamps a thread of the race opens. @param {RaceMemory} memory */
const stampsOf = memory=>(memory.bare === undefined
    ? openStampsTable(/** @type {import('./stamps.js').StampsMemory} */ (memory.stamps))
    : bareStamps(memory.bare));

/**
 * A marker: ranges of up to three pages from any byte, by `seed`, until stopped.
 *
 * @param {RaceMemory} memory @param {number} seed @param {() => boolean} stopped
 */
export function marking(memory, seed, stopped){
    const stamps = stampsOf(memory);
    const takeCount = new Int32Array(memory.takes);
    const begunAt = new Int32Array(memory.started);
    let state = seed >>> 0 || 1;
    const next = ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
    let written = 0;
    while (!stopped())
    {
        const address = (next() % RACE_PAGES) * 4096 + next() % 4096;
        const end = Math.min(address + 1 + next() % (3 * 4096), RACE_PAGES * 4096);
        const begun = Atomics.load(takeCount, 0);
        stamps.mark(address, end - address);
        for (let page = address >>> 12; page <= (end - 1) >>> 12; page++)
        {
            Atomics.store(begunAt, page, begun);
        }
        written++;
    }
    return { written };
}

/**
 * The taker: takes until stopped, checking after each that every mark done before it
 * began was listed by a take from the mark's start on; at the first lost it stops the
 * race. `read` the takes, `torn` the pages lost, `met` the marks found begun during
 * the take before - the race meeting itself.
 *
 * @param {RaceMemory} memory @param {() => boolean} stopped @param {() => void} stop
 */
export function taking(memory, stopped, stop){
    const watcher = stampsOf(memory).watch(0, RACE_PAGES * 4096);
    const takeCount = new Int32Array(memory.takes);
    const begunAt = new Int32Array(memory.started);
    const into = new Uint32Array(RACE_PAGES);
    const listed = new Int32Array(RACE_PAGES).fill(-1);
    const done = new Int32Array(RACE_PAGES);
    let torn = 0;
    let met = 0;
    let k = 0;
    for (; !stopped() && torn === 0; k++)
    {
        for (let page = 0; page < RACE_PAGES; page++)
        {
            done[page] = Atomics.load(begunAt, page);
        }
        Atomics.store(takeCount, 0, k);
        const n = watcher.take(into);
        for (let i = 0; i < n; i++)
        {
            listed[into[i]] = k;
        }
        for (let page = 0; page < RACE_PAGES; page++)
        {
            met += done[page] === k - 1 ? 1 : 0;
            torn += done[page] >= 0 && listed[page] < done[page] ? 1 : 0;
        }
    }
    if (torn > 0)
    {
        stop();
    }
    return { read: k, torn, met };
}
