/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread holding one side of a link (`link-reopen.itest.js`): it joins the
 * identities, opens side b with its identity, calls the other side by the
 * names it is given, posts what came back and then serves the other side's
 * calls, answering with its own tag, until it is terminated.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openIdentities } from './identity.js';
import { openLink } from './link.js';

const { end, table, count, tag, calls } = workerData;
const identity = openIdentities({ memory: table, at: 0, count }).join();
const link = openLink(end, { w: {
    who: ()=>tag,
    echo: (/** @type {unknown} */ value)=>`${tag}:${value}`,
} }, { identity });
/** @type {unknown[]} */
const answers = [];
for (const [method, value] of calls)
{
    answers.push(link.ask('main', method, [value]));
}
parentPort?.postMessage({ id: identity.id, answers });
void link.serve();
