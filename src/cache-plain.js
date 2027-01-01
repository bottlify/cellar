/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A body of the cache entered and left in JavaScript, for what WebAssembly does not reach: a
 * memory of one thread's. Over the same words as the crate's (`rust/src/cache.rs`), which is held
 * to it. A host whose run is one shared memory never asks for it, and may leave the file out.
 */

import { DONE, MOVED_NOW, NOT_HERE_COLD, NOT_HOT, STALE } from './cache-codes.js';
import { COLD, MOVING } from './shared.js';

/**
 * @param {import('./shared.js').IndexView} index
 * @returns {import('./entering.js').Entering}
 */
export const plainEntering = index=>({
    enter(id, nameAt, length, epoch){
        if (!index.enter(id))
        {
            // The state first, then whose it is: a record taken for another
            // name since had that name written before its state.
            const state = index.state(id);
            if (!index.holds(id, nameAt, length, epoch))
            {
                return STALE;
            }
            return state === COLD ? NOT_HERE_COLD : state === MOVING ? MOVED_NOW : NOT_HOT;
        }
        if (!index.holds(id, nameAt, length, epoch))
        {
            index.leave(id);
            return STALE;
        }
        index.stamp(id);
        return DONE;
    },
    leave: index.leave,
});
