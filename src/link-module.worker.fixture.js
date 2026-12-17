/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread holding side b of a link (`link-module.itest.js`) that is sent a compiled
 * module's bytes, compiles them where they lie and runs the module.
 */

import { workerData } from 'node:worker_threads';
import { openLink } from './link.js';

const link = openLink(workerData.end, { code: {
    /**
     * The module of `bytes` compiled and its `run(n)` called: what it answered, and
     * whether the bytes came as a view of the link's memory (lent), not a copy.
     *
     * @param {Uint8Array} bytes @param {number} n
     */
    async run(bytes, n){
        // A view of shared memory, which V8 compiles from; the API's type names unshared.
        const module = await WebAssembly.compile(/** @type {Uint8Array<ArrayBuffer>} */ (bytes));
        const { exports } = await WebAssembly.instantiate(module);
        return { answer: /** @type {(n: number) => number} */ (exports.run)(n),
            lent: bytes.buffer instanceof SharedArrayBuffer, length: bytes.length };
    },
} });
void link.serve();
