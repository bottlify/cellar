/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Identities for tests: a table of its own (`tableOf`), or a place in one table
 * this thread's tests share (`identity`), for a primitive opened on this
 * thread. A worker opens the table from its buffer (`ids`) and joins it.
 */

import { identitiesBytes, openIdentities } from './identity.js';

/**
 * A table of `count` identities in a buffer of its own; `boundMs` how long a
 * repair waits for a fenced thread (5 ms where a test's openings stop for good).
 *
 * @param {number} [count] @param {number} [boundMs]
 */
export const tableOf = (count = 64, boundMs = undefined)=>openIdentities({
    memory: new SharedArrayBuffer(identitiesBytes({ count })), at: 0, count, boundMs });

/** Where the table this thread's tests share lies: a worker opens it from this, and joins. */
export const idsWhere = { memory: new SharedArrayBuffer(identitiesBytes({ count: 4000 })), at: 0,
    count: 4000 };
/** The table this thread's tests share. */
export const ids = openIdentities(idsWhere);

/** A place in `ids`. */
export const identity = ()=>ids.join();
