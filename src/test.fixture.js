/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one `test` every suite takes (lint refuses `node:test`'s own): each test
 * has a time limit of its own, `TEST_TIMEOUT_MS` unless it says another. The
 * limit is the test's, never the file's: a runner's `--test-timeout` would cap
 * a file's tests added up as well, and a file of many slow-machine seconds
 * would fail with none of its tests slow.
 */

import { test as nodeTest } from 'node:test';

/** A test takes 30 s at most; its limit leaves room over that, as a hung one still fails. */
export const TEST_TIMEOUT_MS = 40_000;

/**
 * `node:test`'s `test`, its options given a timeout where they have none.
 *
 * @param {string} name
 * @param {import('node:test').TestOptions | import('node:test').TestFn} [options]
 * @param {import('node:test').TestFn} [fn]
 */
const limited = (name, options, fn)=>(typeof options === 'function'
    ? nodeTest(name, { timeout: TEST_TIMEOUT_MS }, options)
    : nodeTest(name, { timeout: TEST_TIMEOUT_MS, ...options }, fn));

export const test = Object.assign(limited, { before: nodeTest.before, after: nodeTest.after,
    beforeEach: nodeTest.beforeEach, afterEach: nodeTest.afterEach, skip: nodeTest.skip,
    todo: nodeTest.todo });
export default test;
