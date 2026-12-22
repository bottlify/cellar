/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Why each has a file of its own: ../index.js.
export { FRAMES_MOST, FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT,
    FRAME_SEAM, FRAME_TRIMMED, deltaOf, entryBytesFor, frameAt, frameBits, frameDelta, isUnmapped,
    mapFrame, markFrameClosed, markSeams, placeOf, readPlace } from '../frame-table.js';
