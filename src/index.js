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
 *
 * What it exports of each module is a file of its own (`exports/`), and it names them all
 * with `export *`. Named here directly, one list for every module, a bundler that splits
 * the code of several threads (esbuild's `splitting`) kept every module of the list in
 * each thread that imports one name: 310 KB in a worker that reads a journal.
 */

export * from './exports/account.js';
export * from './exports/arena.js';
export * from './exports/bytes.js';
export * from './exports/pages.js';
export * from './exports/frame-table.js';
export * from './exports/frames.js';
export * from './exports/quiet.js';
export * from './exports/identity.js';
export * from './exports/keeper.js';
export * from './exports/buddy.js';
export * from './exports/reader.js';
export * from './exports/shared.js';
export * from './exports/memory.js';
export * from './exports/same-memory.js';
export * from './exports/channel.js';
export * from './exports/bell.js';
export * from './exports/ring.js';
export * from './exports/link.js';
export * from './exports/remote.js';
export * from './exports/journal.js';
export * from './exports/dictionary.js';
export * from './exports/spans.js';
export * from './exports/table.js';
export * from './exports/seqlock.js';
export * from './exports/words.js';
export * from './exports/lending.js';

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
