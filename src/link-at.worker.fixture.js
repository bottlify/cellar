/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker of a run (`link-at.itest.js`) that makes a link in the run's memory, or
 * opens a side of one by its place alone, and calls the other side's thread over it.
 */

import { joined } from './memory.js';
import { createLinkMemory, linkBytes, linkMemoryAt } from './link.js';

const SHAPE = { capacity: 4096, stash: 4096 };

/** @type {Awaited<ReturnType<typeof joined>>} */
let here;
/** The side this worker opened by place. @type {import('./link.js').Link | null} */
let side = null;
const joining = joined({ handlers: { worker: {
    /** A link made in the run's memory, its range this thread's: its place. */
    make(){
        const at = here.place(linkBytes(SHAPE));
        createLinkMemory({ ...SHAPE, memory: here.memory, at });
        return at;
    },
    /** The range of the link at `at` given back, both its sides closed. @param {number} at */
    give(at){
        here.give(at);
        return true;
    },
    /**
     * Side `which` of the link at `at` opened by its place, answering the other side.
     *
     * @param {number} at @param {'a' | 'b'} which
     */
    open(at, which){
        side = here.link(linkMemoryAt(here.memory, at)[which], { peer: {
            whoPlus: (/** @type {number} */ n)=>`${here.extra.name}:${n + 1}`,
        } });
        side.serve().catch(()=>{});
        return true;
    },
    /** The other side's thread asked over the link opened here. @param {number} n */
    ask: n=>/** @type {import('./link.js').Link} */ (side).call('peer', 'whoPlus', [n]),
    /**
     * A second opening of side `which` here: what refused it.
     *
     * @param {number} at @param {'a' | 'b'} which
     */
    openAgain(at, which){
        try
        {
            here.link(linkMemoryAt(here.memory, at)[which]).close();
            return 'opened';
        }
        catch (e){
            return /** @type {Error} */ (e).message;
        }
    },
    /** The side opened here closed. */
    close(){
        side?.close();
        side = null;
        return true;
    },
} } });
here = await joining;
await here.parent.serve();
