# Changelog

The public API is the two entries `@bottlify/cellar` and `@bottlify/cellar/advanced`. A name is added only with a reason, and a name that exists is not removed or changed in meaning without a major version - with two exceptions: 1.1.0, which by the owner's decision of 2026-11-29 changes the 1.0.0 API where its design was wrong rather than keep it beside a second form, and 1.2.0, which by the owner's decision of 2026-11-30 puts the whole cache in one memory and drops the calls that handed its pieces around.

## 1.3.0 - 2026-12-06

What is new, in short:

- **A machine's RAM and the cache in one memory.** `openPages` hands out a shared memory's 64 KiB pages to every thread from one account kept in that memory, and `pageArena` makes those pages a keeper's memory: the cache and a program's RAM come from the same pages under one budget.
- **A page file for a large address space.** `openFrames` maps a space of 64 KiB frames onto those pages through a frame table any thread reads with one test, finds cold frames without an accessed bit, writes them out to the keeper and reads them back on the access that needs them. Frames can be pinned and viewed in place; `discard` drops contents with no write, `offer` and `reclaim` mark contents the program can lose, and `source` backs frames with a file read on first touch, so a clean page is let go of with no write and read again from the file.
- **Messaging and logs between threads.** The ring gains a byte mode (`openByteRing`: write, peek without consuming, consume any count, a reader that never waits, loaded in an AudioWorklet); the journal takes many writers (`writers: n`, a record a slot, a torn or lost record always said); `openLender`/`openBorrower` lend a range to another thread to read in place, stashing it only if the lender must write it before it was read.
- **A thread that ends.** One identity a thread (`openIdentities`) with a fence: `gone(id)` refuses the thread's later writes, waits a bounded time for what it was in the middle of, and repairs pages, frames, quiet, the journal and lending. In a browser, where `terminate()` gives no end to wait for, a zombie worker is refused rather than trusted.
- **A thread serves while it waits.** `whileWaiting(hook)` runs between the short sleeps of every blocking wait, so a thread waited on answers even while it waits itself.
- **The owner says what a body is for.** `coolNow`, `keep`, `keepLater` and `unkeep` send a body to the disk now or keep it hot, through the remote keeper too.

Fixed from 1.2:

- A shared `WebAssembly.Memory` grown by one thread can still hand another thread its old, shorter buffer, even after an atomic handshake (V8 refreshes it at that thread's next interrupt). A reservation placed past that end came back as a view of 0 bytes. Every place that reaches memory another thread may have grown now asks again where the buffer looks short, and a view shorter than asked is never handed.
- A link closed by the other side right after its last messages could end without handling them: the close is now read before the drain.
- Zeroing shared memory goes eight bytes a store (64 KiB in about 1.7 µs instead of 9.5) and allocates nothing; no byte position is aligned with a bit mask, so ranges past 2 GiB are zeroed where they lie.
- Every position or length a public method takes is an integer in its domain, or a `RangeError`.

**If you used 1.2:** no name of the 1.2.0 public API is removed or changes meaning. `openPages`, `openFrames` and `openQuiet` refuse a memory that is not shared. The details of every change are in the changelog's 1.3.0 section.

In detail:

- **A memory grown by another thread.** V8 can hand a thread the shorter buffer it saw before another thread grew a shared `WebAssembly.Memory`, even after an atomic handshake with the grower. A reader cut the views of reservations and bodies placed past that end (a reservation handed back as a view of 0 bytes), and a borrower cut its reads of a lent range. Every place that reaches memory another thread may have grown now asks again where the buffer looks short; a place past the memory throws, and a view shorter than asked is never handed.

- **Pages of one memory.** `openPages` hands out a memory's 64 KiB pages to every thread from one account kept in the memory itself (from the bottom, the memory grown to the highest page given and no further), and `pageArena` makes those pages a keeper's memory: a machine's RAM and the cache are pages of one memory under one account.
- **A run where it is asked for.** `pages.takeAt(page, length)` takes the pages from `page` when every one is free, so a range that grows keeps its pages one run.
- **The pages a keeper holds are what it counts.** An arena says in what unit a range it gives holds memory from the take (`holds`; `pageArena` holds whole 64 KiB pages). A keeper counts every range it takes in that unit - shared and own segments, the index, its disk piece and its own account - so on a machine's pages its budget is exactly the pages it holds, and the machine beside it is refused only where the pages are gone. Before, a 70 000-byte body held two pages and was counted 72 KiB.

- **A thread serves while it waits.** `whileWaiting(hook)` gives a thread a function every blocking wait of Cellar runs between short sleeps - a link's or channel's `ask`, a ring's, a doorbell's. A thread another one waits on answers it even while it waits on that one: before, a side blocked in a link's `ask` to a worker that needed a channel the side serves waited until the worker's time ran out.

- **The owner says what a body is for.** `coolNow(name)` sends a body to the disk now (or away, where it can be made again), not after `coldAfterMs`, and says no where it is read or written. `keep(name)` and `keepLater(name)` bring a cold body back and keep it hot until `unkeep(name)`, for a body read many times in a row; a pin never let go of shows in the figures. Both work through the remote keeper too (op 9, cool).

- **A remote keeper's pages may grow.** `answerKeeper({ pages })` takes the `WebAssembly.Memory` itself as well as a view of it, and reads it as long as it is now: a page placed after the memory grew is put out and read back where before it was refused as outside the pages.

- **A virtual space over one memory.** For a host whose addresses must stay put (an emulator, a translator): `openFrames` maps a space's 64 KiB frames onto the memory's pages through a frame table every reader reads with one test (`entry & 3`), learns which frames are used without an accessed bit (a trim pass, then a soft fault), puts cold frames out to the keeper and reads them back on the access that needs them. Frames are pinned by any thread and released by any other, viewed in place as one piece where they lie in a run, and an eviction writes a frame out only once no thread still holds where it was (`openQuiet`), so a write made through an old mapping is kept; the work that waits for that lies in the shared memory and any thread's `settle` does it. Everything about a frame lies in the shared memory, the same for every thread. A host that names its data needs none of it: it keeps bodies by name.

- **The frame table's reader, said exactly.** An entry keeps why it has `FRAME_CHECK` (`FRAME_CLOSED`, `FRAME_OUT`, `FRAME_TRIMMED`), so a slow path tells them apart in place. A reader that took a delta as `entry & ~3` on its slow path must take `deltaOf(entry)` there (`entry & ~FRAME_ENTRY_BITS`): with a reason in the entry, `& ~3` is 4, 16 or 20 bytes off. `& ~3` stays right on the fast path, where the entry has no `FRAME_CHECK`. `readPlace` is the reader for one address: a place, a fault to ask the owner about, or a real fault.

- **Nothing to run at import.** The package says `"sideEffects": false`, so a bundler drops the modules a program does not use; the package gate imports each entry and each module alone and fails where one changes a global or leaves something running.

- **A thread that ends is said gone.** A worker terminated inside its section held back every page given back and every eviction for good. Whoever owns it now parts its quiet slot from its `exit` event (`quiet.part`), and calls `frames.gone(id)` to take back the frames' lock it held, a frame it was writing out and one it was reading back. Meanwhile `figures().heldBy` names the thread the waiting work is held by, and `lockedBy` the holder of the lock. The pages' account does the same: its grow lock holds its taker's id and a page taken its taker's until placed, so `pages.gone(id, recorded)` - which `frames.gone` calls once the frames are whole - breaks a lock a thread ended holding and gives back the pages it took that the account's owner does not keep, the owner saying which it keeps through `placed` or `recorded`. A thread can end between any two of its stores: the frames and the account are made whole again from their own words, each page always a frame's, on its way back, or free. A dead thread's pins are its host's to let go of (`pinsAtGone` shows them). The account takes a word a page more for it (`pagesAccountBytes`).

- **Frames whose contents may go.** `frames.discard(from, length)` lets a range's contents go now with nothing written - its pages given back, its copies in the page file dropped, its next access a zeroed page. `offer(from, length)` makes a range the first room is made from, its contents going with nothing written, and `reclaim` answers whether they are still there. What went reads as zeros.
- **Frames backed by a file.** `frames.source(from, length, source)` maps a range whose frames are filled by the host's source (`fill(frame, bytes)`, `writable(frame)`) on their first access, through the fault that reads a frame back from the page file - a program's image mapped as a system maps an executable, a page of it read from the file the first time it is touched, the host's relocations applied in its fill. A frame its program may not write is clean: it ages as any frame, and when it leaves - the clock under pressure, an eviction asked for - it goes with nothing written and is filled again on its next access. One it may write is its own from its first fill and goes to the page file like any. Whether a frame has a source and whether it is clean lie in its state word, so every thread sees them; each opening is given the source by its host. `figures()` counts `sourced`, `filled` and `fillFailed`.

- **One identity a thread, with a fence.** `openIdentities({ memory, at, count })` keeps one table of identities in the shared memory; a thread `join`s it and opens the pages, quiet, a journal's writer and a lending's sides with its identity (`openPages({ ..., identity })`, `openQuiet({ ..., identity })`, `openJournal(memory, { identity })`, `openLender(lending, source, { identity })`, `openBorrower(...)`); the frames take theirs from the pages, and check it at every lock and fault. `identities.gone(id)` fences the id - every call that changes shared memory throws `Fenced` from then on, one load - waits a bounded time (`GONE_BOUND_MS`, 1 s) for it to leave what it holds inside a call, runs every primitive's repair, and frees its place under a new generation: a host says a thread gone as soon as it decides it is finished, terminated or not, and may say it again. The journal's `join` and `part`, quiet's slots of their own, the lending's `gone('lender' | 'borrower')` and the pages' own opening counter are gone into it.
- **Lending.** `createLendingMemory({ memory, at, slots, stash })` in a range of the one memory (`lendingBytes` says how long), `openLender` and `openBorrower`: a range lent to another thread is read there later in place (`borrow`, or `begin` and `done`); before the lender writes it again it `claim`s it, which copies it into the stash where the read has not begun, waits for a read under way (serving meanwhile, `LendTimedOut` past its limit), and does nothing for one done. The stash is a ring of bytes in the same range, its rooms taken at the lend; a range of a frame space is pinned while lent. A lend refused answers -1 and is counted; a side whose thread ended is said `gone`.
- **A journal of many writers.** `createJournalMemory({ writers, records, slotBytes })`, `writers` a number: any thread writes, a record a slot, under the one writer's names (`draft`, `commit`) and with the same reader (`read`, `lost`, `written`, `oldest`, `first`). A writer takes a place in the journal's table (`join`, `part`), and one whose thread ended is said `gone`: a slot it left at work is said lost and taken again. A writer claims its sequence by an atomic add and never waits; of two writers a lap apart on one slot one has it and the other's record is dropped (`commit` answers -1) and said lost; a record claimed and not done is waited for, not passed, until a lap later. The reader never takes a torn slot, on any processor: the ordering gate races two writers against two readers.
- **A ring of bytes.** `createRingMemory(capacity, bell, roomBell, 'bytes')` and `openByteRing` make the ring a stream with no records: the reader reads at any offset from its read position without consuming (`peek`, `copy` into its own scratch), consumes any count, and never waits, so an AudioWorklet reads PCM a worker writes. Samples go in and out in their own type (`write` and `copy` take any typed array of numbers) or are read in place (`viewOf(Float32Array)`); `free()` is the bytes free to write, and `room()` the count a consume moves, as in a ring of records. The same counts, close, bells and waits for room as a ring of records, and nothing made per call.

## 1.2.0 - 2026-12-01

What is new, in short:

- **The whole cache in one memory.** The keeper keeps everything in one `WebAssembly.Memory`: its index, every body, its own budget. You can hand it a memory of your own (a virtual machine's RAM, say) with `openKeeper({ memory })`, and it makes no other buffer at all. A thread gets that memory once and reads every body in it, including bodies placed later.
- **The keeper as a page file.** `keeper.evict(name, view, flags)` writes a page to the disk straight from where it lies, even in memory the keeper does not manage, and `keeper.restore(name, view)` reads it back into place. `drop` forgets a page and its copy on the disk; `evictAll` writes many pages in one go (straight from memory when they lie side by side) and tells you how many went out, so you only retry the rest. A page that did not go out leaves the name exactly as it was. The remote keeper can do both, naming a page by where it lies in memory both sides share.
- **Bodies on a frame boundary.** `segmentAlign` makes every segment start on a boundary you choose (4 KiB by default), so a large body can be mapped straight into a program's pages without a copy.
- **Frames go to the browser at any size.** All memory now has a fixed length, so `VideoFrame.copyTo`, `GPUQueue.writeTexture` and OPFS take any body. There is no flag for it any more.

Fixed from 1.1:

- A large body being written to disk in parts is written once: a `save` meanwhile finishes the same write, a `drop` stops it, and `close` ends it, where before it could be written twice and its pack never freed.
- The keeper forgets which worker reserved what once the reservation is committed or let go, instead of keeping it until the worker ends.
- A record replaced while its last reader left, or its writer committed or gave up, is let go of at once instead of holding its room until a later sweep.
- A body of its own segment written again smaller fits a full budget: the pages it no longer needs are given back.
- A channel refuses a request too large for its slots at once, instead of first waiting for a slot.

**If you used 1.1:** all threads of one program must use the same version again, because the shared layout changed (saved data on disk still opens). Changed from 1.1:

- A thread is handed `keeper.shared`, now `{ memory, root }`, and nothing else: `createReader({ shared, keeper })`.
- Removed, as there is nothing left for them to do: `keeper.segmentBuffers()`, the `announce` option, `reader.adopt()`, the `known` argument of `reserve` and `raise`, the `refusedUnseen` and `spareAddressBytes` figures, and `reserveFlags({ fixed })`. `reserveFlags` now refuses any option it does not know, so old code that still passes `fixed` fails loudly instead of quietly.
- `keeper.reserve` and `KeeperCalls.reserve` are `(name, length, flags, place, writer?)`; `raise` is `(name)`. The offset in `place` is where the body lies in the memory, read as an unsigned number (`place[P_OFFSET] >>> 0`).
- New: `createArena({ bytes, most })` makes a memory for the keeper; `createAccountMemory` takes `memory` to place its words in one, and its answer says where they start (`at`); `figures().segmentFailures` counts ranges the memory refused.

## 1.1.1 - 2026-11-30

Two fixes found while building a video editor on Cellar:

- **Cellar loads in an AudioWorklet.** Importing the library made a text decoder at once, and an AudioWorklet has none, so a worklet that imported Cellar never registered. Nothing is taken from the host until it is used; a worklet reads a ring from its `process()` with `drain` or `peek`, never a wait.
- **Large frames handed to the browser.** `VideoFrame.copyTo`, `GPUQueue.writeTexture` and OPFS refuse memory that can grow, and a body larger than a quarter of `segmentBytes` was placed in memory that can. A body reserved with `reserveFlags({ fixed: true })` now always lies in fixed memory, up to a whole segment; one larger is refused at once. A 4K frame needs segments of 32 MiB, not 128 MiB.

## 1.1.0 - 2026-11-29

What is new, in short:

- **One memory budget for everything.** Cellar can now count every byte a program holds - its cache, a WebAssembly memory, compiled code - in one place, and free old cached data first when something new does not fit.
- **Two-way calls.** A link lets two threads call each other; a thread waiting for its answer still answers the other side meanwhile, so the two never lock each other up.
- **Tables.** Counters and small records that one thread writes and any thread reads at any time, without asking the writer. Also a list of handles any thread can take and give back.
- **The cache from any thread.** The thread that owns the cache can be asked from another thread, over a channel or a link.
- **Less waiting, less waking.** Each side of a link sleeps on one word, and a full ring wakes its writer only when the writer is actually waiting for room. A call that could not be sent in its time limit is not sent late.
- **Nothing left stuck.** Space nobody needs any more - a write a thread abandoned, an old record its last reader has left - is reclaimed the next time the cache needs room.

**If you used 1.0.0:** a few calls changed (listed below), and all threads of one program must use the same version, because the shared memory layout changed. Data already saved to disk still opens.

Changed from 1.0.0:

- `INDEX_FILES`, `packFile` and `readSaved` moved to the new entry `@bottlify/cellar/advanced`, together with the other low-level helpers.
- Write options are now one number made by `reserveFlags({ onlyCopy, disk, idle })`: pass it to `reader.reserve(name, length, flags)` and `reader.put(name, bytes, flags)` instead of an options object.
- `keeper.reserve` (and `KeeperCalls.reserve`) is `(name, length, flags, known, place, writer?)`: it fills the `place` array you pass and returns true, or returns false, instead of creating an object.
- `createRingMemory(capacity, bell, roomBell)` takes a second doorbell, rung when room frees up while the writer waits for it.
- Too many queued calls: both a link side and a channel client limit them with `unsentLimit`, and refuse the extra call as not sent.
- A time limit now also covers waiting to send: a call that could not get room in time fails with `ChannelNotSent` or `LinkNotSent`; a limit of 0 sends only if there is room right now.
- A link side closes in one way only, whoever starts it, and only one `serve` may run on a side.
- `account.fits(bytes, kind?, given?)` can count memory about to be given back.
- The shared memory layouts of the cache, rings and tables changed; memory from another version is refused when opened.

Added:

- Memory budget: `createAccountMemory`, `openAccount`, `openCharge`, `memoryBytes`, `ACCOUNT_UNIT`, `RUN_HOLDER`.
- Links: `createLinkMemory`, `openLink`, `LinkClosed`, `LinkNotSent`, `LinkNotAnswered`.
- Tables: `createTableMemory`, `openTable`.
- The cache from another thread: `openKeeperClient`, `serveKeeperChannel`, `answerKeeper`, `keeperWords`, `linkCarrier`.
- Clearer channel errors: `ChannelNotSent` (the call never left) and `ChannelNotAnswered` (it left, no answer in time).
- Helpers: `reserveFlags`, `mayWait` (may this thread block?), `grainsOf`.
- Documentation for each part, including how long data lives, who may write where, and what time limits cover; and a page on [how all this is tested](https://github.com/bottlify/cellar/blob/main/docs/verification.md).

## 1.0.0 - 2026-11-29

The first version on npm. Cellar lets JavaScript threads share memory directly: call each other, pass streams of data and wait for each other, without sending messages through `postMessage`. A small call between two threads takes about 2 µs instead of about 38 µs ([Benchmarks](https://github.com/bottlify/cellar/blob/main/docs/benchmarks.md)); made for the browser, also runs on Node.js 22 and later, no dependencies.

What it contains, one entry, `@bottlify/cellar`: the cache (`openKeeper`, `createReader`, `INDEX_FILES`, `packFile`, `readSaved`), channels (`createChannel`, `openClient`, `openServer`, `ChannelClosed`, `ChannelFailed`), doorbells (`createDoorbell`, `openDoorbell`, `publish`, `ring`, `wake`, `waitFor`, `waitForAsync`, `createSpin`, `deadlineOf`, `SPIN_MS`), rings (`createRingMemory`, `openRing`, `RingClosed`) and journals (`createJournalMemory`, `openJournal`).
