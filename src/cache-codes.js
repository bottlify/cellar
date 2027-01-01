/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How entering a body ends, by the numbers the crate answers (`cache_enter`). */

/** Inside: the body is where its record says, until it is left. */
export const DONE = 0;
/** The body is cold: on the disk, not in a segment. */
export const NOT_HERE_COLD = 1;
/** The body is in no state to be read (written, retired, gone). */
export const NOT_HOT = 2;
/** The keeper is moving the body: it is there, hot or cold once the move is over. */
export const MOVED_NOW = 3;
/** The record is not the name's any more: it went back for another name. */
export const STALE = 4;
