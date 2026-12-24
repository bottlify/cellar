/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pages of a run's memory given back, watched for a write by whoever had them
 * (`createMemory({ watchLeft: true })`): a give signs the page and fills the rest with a pattern,
 * and the take after it looks. What is known of the page lies in it, so any thread may give it and
 * any other take it. A page with no signature - never given, or by a thread that ended - is not
 * looked at; one whose signature was written over is told by the pattern left. For a hunt: 64 KiB
 * written and read at each page given and taken.
 */

const WORD = 0xdbdbdbdb | 0;
const SIGNED = 0x7e57ed01;
/** In a signature's place once it was looked at: the page may go back untouched, unsigned. */
const LOOKED = 0x7e57ed02;
/** The run's counts of it (`Pages.watched`): pages signed, signed ones looked at, writes found. */
export const WATCH_BYTES = 16;
/** The words of a signature: that it is one, the opening that gave, the page's word then, when. */
const HEAD = 4;
/** How many words of a write are said. */
const SHOWN = 16;

/** Whether a page's words are signed. @param {Int32Array} words */
export const isSigned = words=>words[0] === SIGNED;

/**
 * @param {Int32Array} words  a page's @param {number} by  the opening that gives it
 * @param {number} was  the page's word before @param {number} at  the time, ms
 */
export function signPage(words, by, was, at){
    words.fill(WORD, HEAD);
    words[1] = by;
    words[2] = was;
    words[3] = at | 0;
    words[0] = SIGNED;
}

/**
 * What a signed page taken again says was written since, null for nothing; its signature is off
 * after, so it is looked at once.
 *
 * @param {Int32Array} words @param {number} page  its number @param {number} now  ms
 * @returns {string | null}
 */
export function lateWriteOf(words, page, now){
    if (words[0] === LOOKED)
    {
        return null;
    }
    const signed = words[0] === SIGNED;
    const by = words[1];
    const was = words[2];
    const at = words[3];
    let patterned = 0;
    let first = -1;
    let last = -1;
    for (let k = HEAD; k < words.length; k++)
    {
        if (words[k] === WORD)
        {
            patterned++;
            continue;
        }
        first = first < 0 ? k : first;
        last = k;
    }
    words[0] = LOOKED;
    // Half of it the pattern yet: given by a watcher, its signature written over.
    if (signed ? first < 0 : patterned < words.length / 2)
    {
        return null;
    }
    const from = signed ? first : 0;
    const shown = Array.from(words.subarray(from, from + SHOWN), word=>(word >>> 0).toString(16));
    return `memory: page ${page} was written after it was given back: ${
        signed ? `by opening ${by} (its word ${was}), ${now - at | 0} ms ago at the most`
            : 'its signature is written over'}; at byte ${from * 4}, to ${(last < from ? from + HEAD
        : last + 1) * 4} at the last, ${words.length - HEAD - patterned} words: ${shown.join(' ')}`;
}
