/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread holding side b of a link (`link-placed.itest.js`), placing what it answers
 * past the other side's place to gather in a region of the memory of its own: it
 * echoes what it is sent, makes bytes asked for, and says what its region holds.
 */

import { workerData } from 'node:worker_threads';
import { openLink } from './link.js';
import { regionArena } from './link-placed.fixture.js';

const { end, region } = workerData;
const arena = regionArena(end.memory, region.at, region.bytes);
const link = openLink(end, { t: {
    echo: (/** @type {unknown} */ value)=>value,
    /** @param {number} length @param {number} seed */
    make: (length, seed)=>Uint8Array.from({ length }, (_, k)=>(k * 31 + seed) & 255),
    held: ()=>({ held: arena.held(), takes: arena.takes(), placed: link.figures().placed }),
} }, { arena });
void link.serve();
