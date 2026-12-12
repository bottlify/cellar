/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The threads of the lending differential (`lending.itest.js`): a lender that
 * writes ranges, lends them, and writes over ranges at random times after a
 * claim, telling the borrower each lend and the checksum of its bytes as lent - a
 * claim that does not wait, where it answers a lend still read in place, writing
 * nothing there, as a host that renames writes elsewhere; with `room`, each lend
 * taking the room for its copy at the lend, half of them of pieces; each lend asked
 * whether it reads in place before it is told (it does) and the one before once
 * settled (it does not);
 * and a borrower that reads them at random times and in random order, and
 * checks every byte it is handed.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openBorrower, openLender } from './lending.js';
import { openIdentities } from './identity.js';
import { openRing } from './ring.js';

/** @param {number} seed */
const random = seed=>{
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 0x100000000;
    };
};

/** @param {Uint8Array} bytes @param {number} at @param {number} length @param {number} sum */
const checksum = (bytes, at, length, sum)=>{
    for (let k = 0; k < length; k++)
    {
        sum = Math.imul(sum ^ bytes[at + k], 0x01000193);
    }
    return sum >>> 0;
};

/**
 * @param {{ lending: import('./lending.js').LendingMemory, ring: any, seed: number,
 *     count: number, from: number, span: number, ids: any, most?: number, room?: boolean }} data
 */
function lender({ lending, ring, seed, count, from, span, ids, most = 3000, room = false }){
    const next = random(seed);
    const lend = openLender(lending, {}, { identity: openIdentities(ids).join() });
    const out = openRing(ring);
    let lent = 0;
    let refused = 0;
    let renamed = 0;
    /** Answers of `readsInPlace` not as the lend stood. */
    let inPlaceWrong = 0;
    let before = -1;
    /**
     * `[at, at + length)` claimed and written over: by a claim that waits, or half the
     * time one that does not, which writes nothing where a lend still reads the range.
     *
     * @param {number} at @param {number} length @param {(all: Uint8Array) => void} write
     */
    const writeOver = (at, length, write)=>{
        if (next() < 0.5 && lend.claim(at, length, { wait: false }) > 0)
        {
            renamed++;
            return;
        }
        lend.claim(at, length);
        write(bytes());
    };
    const record = new Uint32Array(4);
    const bytes = ()=>new Uint8Array(/** @type {WebAssembly.Memory} */ (lending.memory).buffer);
    for (let n = 0; n < count; n++)
    {
        const length = 1 + Math.floor(next() * most);
        const address = from + Math.floor(next() * (span - length));
        // Its bytes, written after a claim as every write here is.
        writeOver(address, length, memory=>{
            for (let k = 0; k < length; k++)
            {
                memory[address + k] = (n * 31 + k) & 255;
            }
        });
        const all = bytes();
        const slot = lend.lend(address, length, room ? { room, pieces: next() < 0.5 }
            : undefined);
        if (slot < 0)
        {
            refused++;
            continue;
        }
        lent++;
        // Lent and not told: it reads in place; the one before, settled, no more.
        inPlaceWrong += lend.readsInPlace(slot) ? 0 : 1;
        inPlaceWrong += before >= 0 && lend.settled(before) && lend.readsInPlace(before) ? 1 : 0;
        before = slot;
        record[0] = slot;
        record[1] = address;
        record[2] = length;
        record[3] = checksum(all, address, length, 0x811c9dc5);
        out.writeWaiting(new Uint8Array(record.buffer), 60_000);
        // At random times a range written over, after its claim.
        if (next() < 0.5)
        {
            const over = 1 + Math.floor(next() * 4000);
            const at = from + Math.floor(next() * (span - over));
            writeOver(at, over, memory=>memory.fill(0xee, at, at + over));
        }
    }
    out.close();
    const figures = lend.figures();
    // The side given up, its lends left for the borrower: the test opens the next.
    lend.close({ leave: true });
    return { lent, refused, renamed, inPlaceWrong, figures };
}

/**
 * @param {{ lending: import('./lending.js').LendingMemory, ring: any, seed: number,
 *     ids: any }} data
 */
function borrower({ lending, ring, seed, ids }){
    const next = random(seed ^ 0x5bd1e995);
    const borrow = openBorrower(lending, {}, { identity: openIdentities(ids).join() });
    const into = openRing(ring);
    /** Lends told and not read yet: slot, checksum. @type {[number, number][]} */
    const held = [];
    const pause = new SharedArrayBuffer(4);
    let read = 0;
    let wrong = 0;
    let sum = 0;
    /** @param {Uint8Array} bytes @param {number} offset @param {number} length */
    const use = (bytes, offset, length)=>{
        sum = checksum(bytes, offset, length, sum);
        // A read that takes a while, now and then.
        if (next() < 0.05)
        {
            Atomics.wait(new Int32Array(pause), 0, 0, 0.2);
        }
    };
    const readOne = ()=>{
        const at = Math.floor(next() * held.length);
        const [slot, expected] = held[at];
        held.splice(at, 1);
        sum = 0x811c9dc5;
        if (!borrow.borrow(slot, use))
        {
            throw new Error(`slot ${slot} was not lent`);
        }
        read++;
        wrong += sum === expected ? 0 : 1;
    };
    let closed = false;
    while (!closed || held.length > 0)
    {
        // Closed looked at before the drain (ring.md, the reader): the last
        // records and the close may land between a drain and a later look.
        const wasClosed = into.closed();
        const got = into.drain((/** @type {Uint8Array} */ record)=>{
            const view = new DataView(record.buffer, record.byteOffset, 16);
            held.push([view.getUint32(0, true), view.getUint32(12, true)]);
        }, 64);
        closed = got === 0 && wasClosed;
        // Read some of what is held, in random order, at random times.
        for (let more = held.length > 0; more; more = held.length > 0
            && (closed || held.length > 8 || next() < 0.3))
        {
            readOne();
        }
    }
    return { read, wrong, figures: borrow.figures() };
}

/**
 * The words of the race between a claim and `expect` (`lending.itest.js` names them the
 * same): the lend, the round it was lent in, the round the borrower spins on, the round claimed.
 */
const LENT_LEND = 0;
const LENT_ROUND = 1;
const SPUN = 2;
const CLAIMED = 3;

/**
 * The borrower of that race: each round it is told a lend and asks `expect` of it again
 * and again while the lender claims it, then reads it - every answer true, the bytes as
 * lent.
 *
 * @param {{ lending: import('./lending.js').LendingMemory, ids: any, control: SharedArrayBuffer,
 *     rounds: number, from: number, length: number }} data
 */
function expecter({ lending, ids, control, rounds, from, length }){
    const borrow = openBorrower(lending, {}, { identity: openIdentities(ids).join() });
    const words = new Int32Array(control);
    const read = new Uint8Array(length);
    let refused = 0;
    let wrong = 0;
    let asked = 0;
    for (let round = 1; round <= rounds; round++)
    {
        Atomics.wait(words, LENT_ROUND, round - 1);
        const lend = Atomics.load(words, LENT_LEND);
        Atomics.store(words, SPUN, round);
        Atomics.notify(words, SPUN);
        // Once more after the claim, as well as while it is made.
        for (let last = false; !last; asked++)
        {
            last = Atomics.load(words, CLAIMED) === round;
            refused += borrow.expect(lend) ? 0 : 1;
        }
        borrow.readInto(from, length, read);
        borrow.finish();
        wrong += read.every(byte=>byte === (round & 255)) ? 0 : 1;
    }
    return { refused, wrong, asked, figures: borrow.figures() };
}

/**
 * A borrower told each lend as it comes (`expect`), which at random times reads one
 * (`borrow`, checking its bytes as lent), releases one unread (`release`), or asks
 * which lends cross a range (`over`), checking the answer - each lend's range, newest
 * first - against its own list of the lends told and not done.
 *
 * @param {{ lending: import('./lending.js').LendingMemory, ring: any, seed: number,
 *     ids: any }} data
 */
function teller({ lending, ring, seed, ids }){
    const next = random(seed ^ 0x2545f491);
    const borrow = openBorrower(lending, {}, { identity: openIdentities(ids).join() });
    const into = openRing(ring);
    /** Lends told and not done, oldest first: lend, address, length, checksum. @type {number[][]} */
    const told = [];
    /** @type {number[]} */
    const over = [];
    const counts = { read: 0, released: 0, refused: 0, wrong: 0, overs: 0, overWrong: 0,
        crossed: 0 };
    let sum = 0;
    /** @param {Uint8Array} bytes @param {number} offset @param {number} length */
    const use = (bytes, offset, length)=>{
        sum = checksum(bytes, offset, length, sum);
    };
    const act = ()=>{
        const pick = next();
        if (pick < 0.3)
        {
            const lo = told.length === 0 ? 0 : told[Math.floor(next() * told.length)][1] - 2000;
            const length = 1 + Math.floor(next() * 6000);
            const count = borrow.over(lo, length, over);
            /** @type {number[]} */
            const want = [];
            for (let k = told.length - 1; k >= 0; k--)
            {
                const [lend, address, bytes] = told[k];
                if (address < lo + length && address + bytes > lo)
                {
                    want.push(lend, address, bytes);
                }
            }
            counts.overs++;
            counts.crossed += count;
            counts.overWrong += count * 3 === want.length && over.length === want.length
                && want.every((value, k)=>over[k] === value) ? 0 : 1;
            return;
        }
        if (told.length === 0)
        {
            return;
        }
        const [lend, , , expected] = told.splice(Math.floor(next() * told.length), 1)[0];
        if (pick < 0.6)
        {
            counts.refused += borrow.release(lend) ? 0 : 1;
            counts.released++;
            return;
        }
        sum = 0x811c9dc5;
        counts.refused += borrow.borrow(lend, use) ? 0 : 1;
        counts.read++;
        counts.wrong += sum === expected ? 0 : 1;
    };
    let closed = false;
    while (!closed || told.length > 0)
    {
        const wasClosed = into.closed();
        const got = into.drain((/** @type {Uint8Array} */ record)=>{
            const view = new DataView(record.buffer, record.byteOffset, 16);
            const lend = view.getUint32(0, true);
            counts.refused += borrow.expect(lend) ? 0 : 1;
            told.push([lend, view.getUint32(4, true), view.getUint32(8, true),
                view.getUint32(12, true)]);
        }, 64);
        closed = got === 0 && wasClosed;
        for (let more = told.length > 0; more; more = told.length > 0
            && (closed || told.length > 8 || next() < 0.3))
        {
            act();
        }
    }
    return { ...counts, figures: borrow.figures() };
}

/**
 * A borrower that ends a lend a claim of the lender sleeps on, from its own thread: told
 * the lend, it begins it (but for `release-lent`, a lend whose claim found no room), waits
 * until the claim counted its wait and a while more, so the claim sleeps, then ends it -
 * `done` or `release` (a side said gone ends its lends by the same move, `moveFrom`).
 *
 * @param {{ lending: import('./lending.js').LendingMemory, ids: any, control: SharedArrayBuffer,
 *     how: 'done' | 'release-read' | 'release-lent' }} data
 */
function ender({ lending, ids, control, how }){
    const borrow = openBorrower(lending, {}, { identity: openIdentities(ids).join() });
    const words = new Int32Array(control);
    Atomics.wait(words, 1, 0);
    const lend = Atomics.load(words, 0);
    if (how === 'release-lent')
    {
        borrow.expect(lend);
    }
    else if (borrow.begin(lend) === -1)
    {
        throw new Error('not lent');
    }
    const waited = borrow.figures().waited;
    Atomics.store(words, 2, 1);
    Atomics.notify(words, 2);
    while (borrow.figures().waited === waited)
    {
        Atomics.wait(words, 3, 0, 1);
    }
    Atomics.wait(words, 3, 0, 50);
    if (how === 'done')
    {
        borrow.done(lend);
    }
    else if (!borrow.release(lend))
    {
        throw new Error('not released');
    }
    return { how };
}

const roles = /** @type {Record<string, (data: any) => object>} */ ({ lender, borrower,
    expecter, teller, ender });
parentPort?.postMessage(roles[workerData.role](workerData));
