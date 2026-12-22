/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * @bottlify/cellar - shared-memory primitives for multithreaded JavaScript:
 * the bell two threads wait on each other by, byte rings, journals (one
 * writer, any readers, the oldest written over), calls between two threads
 * (channels) and both ways with values (links), tables of numbers one
 * thread stores and any reads, and a cache of bodies in shared memory read
 * in place by name, under one budget, idle ones on the disk (OPFS), its
 * keeper reached from any thread by one binary protocol (remote keeper);
 * words guest code and host threads share, a lock over them and a ring of
 * many writers, by one contract for both;
 * and the account that budget is, which counts the memory others hold
 * beside it, any thread taking from it and giving back.
 */

export { ACCOUNT_UNIT, RUN_HOLDER, accountBytes, createAccountMemory, openAccount,
    openCharge } from './account.js';
export { createArena } from './arena.js';
export { WrongLayout, bufferReaching, reaches, viewReaching, zero } from './bytes.js';
export { PAGE_BYTES, RoomRefused, openPages, pageArena, pagesAccountBytes } from './pages.js';
export { FRAMES_MOST, FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT,
    FRAME_SEAM, FRAME_TRIMMED, deltaOf, entryBytesFor, frameAt, frameBits, frameDelta, isUnmapped,
    mapFrame, markFrameClosed, markSeams, placeOf, readPlace } from './frame-table.js';
export { DETACHED_MOST, MOST_PINS, frameName, framesBytes, openFrames } from './frames.js';
export { openQuiet, quietBytes } from './quiet.js';
export { Fenced, GONE_BOUND_MS, LockHeld, breakOwned, identitiesBytes, lockOwned, openIdentities,
    unlockOwned } from './identity.js';
export { openKeeper } from './keeper.js';
export { grainsOf } from './buddy.js';
export { NoRoom, createReader } from './reader.js';
export { reserveFlags } from './shared.js';
export { RunBroken, createMemory, joined, openMemory } from './memory.js';
export { copyWithinRun } from './same-memory.js';
export { ChannelClosed, ChannelFailed, ChannelNotAnswered, ChannelNotSent, channelBytes,
    createChannel, openClient, openServer } from './channel.js';
export { CannotWait, SPIN_MS, createDoorbell, deadlineOf, doorbellBytes, mayWait, openDoorbell,
    serveWhileWaiting } from './bell.js';
export { GatherRefused, RingClosed, createRingMemory, openByteRing, openRing, ringBytes,
    ringMemoryAt } from './ring.js';
export { LinkAnswersNotSent, LinkClosed, LinkFailureCut, LinkNotAnswered, LinkNotSent,
    LinkRecordRefused, createLinkMemory, linkBytes, linkMemoryAt, openLink } from './link.js';
export { answerKeeper, keeperWords, linkCarrier, openKeeperClient,
    serveKeeperChannel } from './remote.js';
export { createJournalMemory, journalBytes, openJournal } from './journal.js';
export { createDictionaryMemory, dictionaryBytes, openDictionary } from './dictionary.js';
export { createSpansMemory, openSpans, spansBytes } from './spans.js';
export { createTableMemory, openTable, tableBytes } from './table.js';
export { WriteUnderWay, createSeqlockMemory, openSeqlock, seqlockBytes } from './seqlock.js';
export { LOCK_FREE, LOCK_HELD, LOCK_SLEEPERS, openWords, openWritersRing, wordsBytes }
    from './words.js';
export { IN_PIECES, IN_PLACE, LendTimedOut, MOST_PIECES, createLendingMemory,
    lendingBytes, openBorrower, openLender } from './lending.js';

/** @typedef {import('./dictionary.js').Dictionary} Dictionary */
/** @typedef {import('./spans.js').Spans} Spans */
/** @typedef {import('./account.js').Account} Account */
/** @typedef {import('./account.js').AccountMemory} AccountMemory */
/** @typedef {import('./account.js').AccountReport} AccountReport */
/** @typedef {import('./keeper.js').Keeper} Keeper */
/** @typedef {import('./pages.js').Pages} Pages */
/** @typedef {import('./identity.js').Identities} Identities */
/** @typedef {import('./identity.js').Identity} Identity */
/** @typedef {import('./frames.js').Frames} Frames */
/** @typedef {import('./frames.js').FrameAnswer} FrameAnswer */
/** @typedef {import('./frames.js').PageFile} PageFile */
/** @typedef {import('./frames.js').PageFileByFrame} PageFileByFrame */
/** @typedef {import('./frames.js').FrameSource} FrameSource */
/** @typedef {import('./frame-table.js').FrameTable} FrameTable */
/** @typedef {import('./quiet.js').Quiet} Quiet */
/** @typedef {import('./keeper.js').KeeperOptions} KeeperOptions */
/** @typedef {import('./keeper.js').Disk} Disk */
/** @typedef {import('./keeper.js').DiskFile} DiskFile */
/** @typedef {import('./reader.js').Reader} Reader */
/** @typedef {import('./reader.js').KeeperCalls} KeeperCalls */
/** @typedef {import('./shared.js').DiskPolicy} DiskPolicy */
/** @typedef {import('./shared.js').SharedIndex} SharedIndex */
/** @typedef {import('./channel.js').ChannelOptions} ChannelOptions */
/** @typedef {import('./channel.js').Handler} ChannelHandler */
/** @typedef {import('./bell.js').WaitEnd} WaitEnd */
/** @typedef {import('./bell.js').DoorbellMemory} DoorbellMemory */
/** @typedef {import('./bell.js').Doorbell} Doorbell */
/** @typedef {import('./ring.js').RingMemory} RingMemory */
/** @typedef {import('./memory.js').MemoryHandle} MemoryHandle */
/** @typedef {import('./memory.js').MemoryOptions} MemoryOptions */
/** @typedef {import('./ring.js').Ring} Ring */
/** @typedef {import('./ring.js').ByteRing} ByteRing */
/** @typedef {import('./journal.js').JournalMemory} JournalMemory */
/** @typedef {import('./journal.js').Journal} Journal */
/** @typedef {import('./lending.js').LendingMemory} LendingMemory */
/** @typedef {import('./lending.js').LendSource} LendSource */
/** @typedef {import('./link.js').LinkEnd} LinkEnd */
/** @typedef {import('./link.js').Link} Link */
/** @typedef {import('./link.js').Handlers} LinkHandlers */
/** @typedef {import('./link.js').WordsHandler} WordsHandler */
/** @typedef {import('./remote.js').KeeperServed} KeeperServed */
/** @typedef {import('./remote.js').Carrier} KeeperCarrier */
/** @typedef {import('./remote.js').KeeperClient} KeeperClient */
/** @typedef {import('./seqlock.js').SeqlockLayout} SeqlockLayout */
/** @typedef {import('./table.js').TableMemory} TableMemory */
/** @typedef {import('./table.js').Table} Table */
/** @typedef {import('./words.js').Words} Words */
/** @typedef {import('./words.js').WordLock} WordLock */
/** @typedef {import('./words.js').WritersRing} WritersRing */
/** @typedef {import('./words.js').WritersLayout} WritersLayout */
