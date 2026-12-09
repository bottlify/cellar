/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * @bottlify/cellar/advanced - what wiring and tools need past the primitives:
 * the placement words of a direct `reserve` (a keeper served by hand), the
 * saved index read without a keeper, the codec links carry values in, and
 * text read from UTF-8 bytes where they lie. Kept apart so that the root is
 * the API a program writes against.
 *
 * @module
 */

export { INDEX_FILES, packFile, readSaved } from './keeper.js';
export { PLACE_GRAIN, PLACE_WORDS, P_ID, P_MARK, P_OFFSET, P_SEGMENT, placeWord, wordPlace }
    from './shared.js';
export { decodeValue, encodeInto, encodeValue } from './codec.js';
export { textOf } from './text.js';
