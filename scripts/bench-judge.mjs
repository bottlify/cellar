/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How the speed gate (`bench-gate.mjs`) judges a workload: by the ratios of its rounds, each of
 * two processes run within seconds, and the 95 % interval of their median by a seeded bootstrap,
 * so the same values give the same verdict.
 */

/** Slower by less than this is no slower, whatever the rounds say. */
export const SLOWER = 1.03;
/** The reference further from itself than this moved: half of what is looked for. */
const MOVED = 1.015;
const RESAMPLES = 4000;

/** @param {number[]} values */
export const median = values=>{
    const sorted = [...values].sort((a, b)=>a - b);
    const half = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

/**
 * The median of the rounds' ratios `values[k] / base[k]`, and the ends of its interval.
 *
 * @param {number[]} values @param {number[]} base
 */
export const weigh = (values, base)=>{
    const ratios = values.map((value, k)=>value / base[k]);
    let state = 12345;
    const random = ()=>{
        state = (Math.imul(state ^ (state >>> 15), 1 | state) + 0x6D2B79F5) | 0;
        return (state >>> 0) / 2 ** 32;
    };
    const medians = Array.from({ length: RESAMPLES }, ()=>median(ratios.map(
        ()=>ratios[Math.floor(random() * ratios.length)]))).sort((a, b)=>a - b);
    return { ratio: median(ratios), low: medians[RESAMPLES * 0.025],
        high: medians[RESAMPLES * 0.975] };
};

/**
 * What rounds of a workload say: `unjudged` where the reference given twice differs from itself
 * (`MOVED`), as the machine moved; `slower` where all of the interval is past `SLOWER`; else `ok`.
 *
 * @typedef {{ now: number[], reference: number[], control: number[] }} Rounds
 * @param {Rounds} rounds
 */
export const judge = ({ now, reference, control })=>{
    const itself = weigh(control, reference);
    const weighed = weigh(now, reference);
    return { ...weighed, control: itself, verdict: itself.low > MOVED || itself.high < 1 / MOVED
        ? 'unjudged'
        : weighed.low > SLOWER ? 'slower' : 'ok' };
};
