/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The root's `openKeeper`: the keeper's code loaded as one is opened, so a thread whose code
 * only names it, in a build that splits several threads' (`index.js`), loads none.
 */

/**
 * Opens a keeper. Where the keeper's file does not come it fails with the engine's error,
 * nothing taken of the memory, and may be called again.
 *
 * @param {import('./keeper.js').KeeperOptions} options  as they are at the call
 * @returns {Promise<import('./keeper.js').Keeper>}
 */
export async function openKeeper(options){
    const asked = { ...options };
    const keeper = await import('./keeper.js');
    return keeper.openKeeper(asked);
}
