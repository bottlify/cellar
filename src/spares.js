/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records kept for their next use, the last given back taken first. An array's own `pop` lets go
 * of its store as its last one leaves, and the next `push` makes another: 76 bytes a wait in
 * Chrome until its code is compiled well, for a list of one. This one keeps its room.
 *
 * @template T
 */
export const createSpares = ()=>{
    /** @type {T[]} */
    const kept = [];
    let count = 0;
    return {
        /** @returns {T | undefined} */
        pop: ()=>(count > 0 ? kept[--count] : undefined),
        /** @param {T} one */
        push(one){
            kept[count++] = one;
        },
    };
};
