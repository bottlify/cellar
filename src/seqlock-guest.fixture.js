/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A guest's read of a seqlock (docs/seqlock.md, "A guest's read") as a
 * translator emits it: no opening, only the bytes of `layout` in the whole
 * memory, each guest `mov` of a word an atomic load of it (docs/words.md),
 * in the order the guest's sequence gives - the generation, the words, the
 * generation again.
 */

/**
 * One look: the even generation of a whole copy into `into`, else -1.
 *
 * @param {SharedArrayBuffer} buffer
 * @param {import('./seqlock.js').SeqlockLayout} layout
 * @param {Int32Array} into
 */
export function guestRead(buffer, { generation, words, count }, into){
    const memory = new Int32Array(buffer);
    // mov eax, [generation]; test eax, 1; jnz busy
    const before = Atomics.load(memory, generation >>> 2);
    if ((before & 1) !== 0)
    {
        return -1;
    }
    // mov ecx, [words + 4 * i]; mov [into + 4 * i], ecx
    for (let i = 0; i < count; i++)
    {
        into[i] = Atomics.load(memory, (words >>> 2) + i);
    }
    // cmp eax, [generation]; jne again
    return Atomics.load(memory, generation >>> 2) === before ? before >>> 0 : -1;
}
