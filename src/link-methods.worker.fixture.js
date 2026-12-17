/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The serving side of the gate of methods of a fixed schema (`link-methods.itest.js`):
 * it answers the seed's methods with the gate's handlers, declaring nothing - a method's
 * schema crosses with its name - until the link closes; a call told that fails is
 * kept.
 */

import { workerData } from 'node:worker_threads';
import { handlersOf, methodsOf } from './link-methods.fixture.js';
import { openLink } from './link.js';

const { end, seed } = workerData;
/** @type {any[]} */
const log = [];
/** @type {import('./link.js').Link} */
/** @type {string[]} */
const failed = [];
// A call told that fails has nobody to answer: its failure kept, in the order it failed,
// which an answer asked back first makes the timing's.
const link = openLink(end, handlersOf(methodsOf(seed), log, failed, ()=>link), {
    onTellFailure: (e, target, method)=>failed.push(`${target}.${method}: ${
        /** @type {Error} */ (e).message}`) });
await link.serve();
