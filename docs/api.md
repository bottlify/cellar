# API - what each entry exports

Two entries. `@bottlify/cellar` is the API a program writes against: the primitives, their options and their errors. `@bottlify/cellar/advanced` is what wiring and tools need past it: a keeper served by hand, the saved index read without a keeper, the codec a link carries values in. A name is in one of them; the list below is checked against both by `src/api.test.js`, so a name added, taken away or moved is a change made here on purpose. A name is added only with a reason, and one that exists is not removed or changed in meaning without a major version - but for two releases the owner decided otherwise: 1.1.0 changed 1.0.0 names where their design was wrong, and 1.2.0 dropped the calls that handed the cache's pieces around when the whole cache went into one memory. [Changelog](../CHANGELOG.md) lists each such change, and records every release.

Every call that takes an amount, a size, a position or a sequence refuses one outside its domain - a fraction, a negative, NaN or no number at all among them - with a `RangeError` before anything changes; a call that cannot be done now answers false or null and changes nothing, unless its page says otherwise. Blocking calls (`ask`, `waitFor`, a blocking `reserve` over a channel) may run only where `mayWait()` is true. What a thread that ended leaves behind, and what the host does about it, is [Lifecycle](lifecycle.md).

## @bottlify/cellar

| Names | What | Calls | Page |
| --- | --- | --- | --- |
| `createAccountMemory`, `openAccount`, `openCharge`, `memoryBytes`, `ACCOUNT_UNIT`, `RUN_HOLDER` | One budget by kind and by holder; a charge of any size counted in units; the exact bytes a primitive's memory holds | sync | [Account](account.md) |
| `openPages`, `pageArena`, `pagesAccountBytes`, `PAGE_BYTES` | One memory's 64 KiB pages from one account in the memory itself, any thread taking and giving back with Atomics, the memory as long as what was given: a machine's RAM and the cache's segments as pages of one memory | sync | [Cache](cache.md#pages-of-one-memory) |
| `openFrames`, `framesBytes`, `mapFrame`, `markSeams`, `markFrameClosed`, `deltaOf`, `readPlace`, `placeOf`, `isUnmapped`, `FRAME_BYTES`, `FRAME_CHECK`, `FRAME_SEAM`, `FRAME_CLOSED`, `FRAME_OUT`, `FRAME_TRIMMED`, `FRAME_ENTRY_BITS` | A virtual space whose addresses stay put over one memory: a frame table every reader reads (`entry & 3`), frames backed by its pages or by a source (a file mapped as it lies, a frame filled from it on its first access and, clean, let go of with nothing written), trimmed to learn use, cold ones put out to the keeper and read back on the access that needs them, pinned, viewed in place | sync; a fault blocks while a frame is read back or filled | [Frames](frames.md) |
| `openIdentities`, `identitiesBytes`, `Fenced`, `GONE_BOUND_MS` | One identity a thread in the shared memory, every primitive opened with it; `gone(id)` fences it - every call that changes shared memory refuses it with `Fenced` - waits a bounded time for it to leave, repairs and frees it | sync | [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence) |
| `openQuiet`, `quietBytes` | Work that waits until no thread holds what it read before: an epoch word a thread in the memory | sync | [Frames](frames.md#quiet) |
| `openKeeper`, `createReader`, `createArena`, `reserveFlags`, `grainsOf` | The cache: one keeper, readers on any thread, bodies read in place, cold on a disk, all of it in one memory (`createArena`, or a host's own given as `memory`); the keeper as a page file too (`evict`, `evictAll`, `restore`, `drop`) | sync; the keeper's `ready` async | [Cache](cache.md) |
| `answerKeeper`, `serveKeeperChannel`, `keeperWords`, `openKeeperClient`, `linkCarrier` | The keeper from another thread over a channel or a link | sync, blocking or async by call | [Remote keeper](remote.md) |
| `createChannel`, `openClient`, `openServer`, `ChannelClosed`, `ChannelFailed`, `ChannelNotAnswered`, `ChannelNotSent` | Calls from one thread to another | blocking or async | [Channel](channel.md) |
| `createLinkMemory`, `openLink`, `LinkClosed`, `LinkNotAnswered`, `LinkNotSent` | Calls both ways with values; word calls in place | blocking or async | [Link](link.md) |
| `createRingMemory`, `openRing`, `openByteRing`, `RingClosed` | One writer, one reader: records, or a stream of bytes read at any offset and consumed by any count (`createRingMemory(..., 'bytes')`), its reader never waiting | sync; the writer's waits blocking or async | [Ring](ring.md) |
| `createLendingMemory`, `lendingBytes`, `openLender`, `openBorrower`, `LendTimedOut`, `LEND`, `IN_PLACE` | A range of the one memory lent from one thread to another and read later in place; a claim before the lender writes it again stashes it, waits a read out, or does nothing; the stash a ring of rooms taken at the lend | sync; a claim blocks while a read ends | [Lending](lending.md) |
| `createJournalMemory`, `openJournal` | One writer or many (`writers: n`, a record a slot, a writer said gone when its thread ends), any readers; the oldest records written over, a record lost said so | sync | [Journal](journal.md) |
| `createTableMemory`, `openTable` | Numbers one thread stores and any reads; slots any thread claims | sync | [Table](table.md) |
| `waitFor`, `waitForAsync`, `wake`, `publish`, `ring`, `createDoorbell`, `openDoorbell`, `createSpin`, `deadlineOf`, `mayWait`, `SPIN_MS` | Waiting on a shared word, one wait for several sources | blocking or async | [Bell](bell.md) |
| `whileWaiting` | What a thread serves while any blocking wait of Cellar holds it (a link's or channel's `ask`, a ring's, a doorbell's), so a thread another waits on answers it even while it waits itself | sync | [Bell](bell.md#serving-while-waiting) |

## @bottlify/cellar/advanced

| Names | What | Page |
| --- | --- | --- |
| `PLACE_WORDS`, `P_ID`, `P_SEGMENT`, `P_OFFSET`, `P_MARK` | The words a keeper's `reserve` writes its placement into, for one called directly (a keeper served by hand) | [Cache](cache.md) |
| `readSaved`, `INDEX_FILES`, `packFile` | The saved index read without opening a keeper, and the names of its files | [Cache](cache.md) |
| `encodeValue`, `decodeValue` | The values a link carries, as bytes | [Link](link.md) |
| `textOf` | UTF-8 bytes read as text, `textOf(bytes)`: the text the remote keeper and links carry names in | this page |

## Figures

What a primitive counts it answers from one method, `figures()`: the keeper, a reader, an account and a link alike. Its names follow one rule, checked by `src/api.test.js`:

- an event counted is named for the event (`reserved`, `refused`, `hits`, `diskFailures`);
- an amount of memory ends in `Bytes` (`placedBytes`), a time in `Ms` (`waitedMs`);
- the most a measure reached is that measure's name and `Peak` (`usedPeak`, `segmentBytesPeak`, `waitingPeak`), never a leading `peak`;
- a loss is said as one (`lostAtClose`, `lostOnDisk`), never as a count among others' events.

`figures()` is a snapshot made of separate reads: each number is one the primitive held, not all of them at one instant. A keeper's walks its records and makes objects; a hot path does not call it at each step.
