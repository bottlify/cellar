# Changelog

The public API is the two entries `@bottlify/cellar` and `@bottlify/cellar/advanced`. A name is added only with a reason, and a name that exists is not removed or changed in meaning without a major version - with one exception, 1.1.0, which by the owner's decision of 2026-11-29 changes the 1.0.0 API where its design was wrong rather than keep it beside a second form.

## Unreleased

- **The keeper as a page file.** `keeper.evict(name, view, flags)` writes a page to the disk from where it lies, in memory the keeper does not place, and `keeper.restore(name, view)` reads it back to its own place; `drop` forgets it, `evictAll` puts out many in one write. The remote keeper carries both, a page named as a range of memory the two sides share.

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
