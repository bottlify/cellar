/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bodies of the drop-by-prefix race: each one's bytes follow from its
 * name, so a reader tells a body that is not its name's.
 */

/** @param {string} name */
export const bodyFor = name=>{
    let hash = 0x811c9dc5;
    for (let i = 0; i < name.length; i++)
    {
        hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
    }
    const body = new Uint8Array(1500 + ((hash >>> 0) % 2000));
    for (let i = 0; i < body.length; i++)
    {
        body[i] = (hash + i * 31) & 255;
    }
    return body;
};
