/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-ring.test.js`: one side of a ring, in Rust or in JavaScript. */

import { parentPort, workerData } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';
import { openRing, ringMemoryAt } from './ring.js';

const { role, side, memory, at, count } = workerData;
/** Records are of four bytes, their number, and up to so many more. */
const MOST = 200;
/** @param {number} n */
const lengthOf = n=>4 + n * 7 % MOST;

/** The same as `gate_writer` and `gate_reader` do. */
const inJavaScript = ()=>{
    const ring = openRing(ringMemoryAt(memory, at));
    const view = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.length);
    let slept = 0;
    for (let n = 0; n < count; n++)
    {
        if (role === 'writer')
        {
            const place = ring.reserveWaiting(lengthOf(n));
            view.setInt32(place, n, true);
            for (let k = 4; k < lengthOf(n); k++)
            {
                ring.bytes[place + k] = n + k;
            }
            ring.commit();
            continue;
        }
        let record = ring.peekAt();
        while (record === null)
        {
            const seen = ring.bell.seen();
            record = ring.peekAt();
            if (record === null)
            {
                slept++;
                ring.bell.wait(seen, Infinity);
            }
        }
        let right = record.length === lengthOf(n) && view.getInt32(record.at, true) === n;
        for (let k = 4; k < record.length; k++)
        {
            right &&= record.bytes[record.at + k] === (n + k & 0xff);
        }
        if (!right)
        {
            return -8;
        }
        ring.release();
    }
    return slept;
};

const gate = gateOver(memory);
parentPort?.postMessage(side !== 'Rust' ? inJavaScript()
    : (role === 'writer' ? gate.gate_writer : gate.gate_reader)(at / 4, count, MOST));
