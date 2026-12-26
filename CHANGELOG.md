# Changelog

The public API is the two entries `@bottlify/cellar` and `@bottlify/cellar/advanced` ([API](docs/api.md)): their names, what each call takes and answers, and the members a page names of what a call answers. From 2.0.0 a name is removed, renamed or changed in meaning only in a major version, and added in a minor one; a fix of behaviour under its contract is a patch. A set of named answers or reasons (`WaitEnd`, `FrameAnswer`, `RoomRefused.why`, `NoRoom.reason`, `WrongLayout.kind`) is open: a minor version may add a value, so code that branches on one keeps a default branch. An interface the host implements (`KeeperCalls`, `Disk`, `DiskFile`, `PageFile`, `FrameSource`, `KeeperCarrier`, `LendSource`, `LinkHandlers`, `WordsHandler`) grows in a minor version only by optional members. A shared layout (the memory's head, a primitive's words) may change in any version: every thread of a run uses one version (the [README](README.md#install)). Before 2.0.0 the owner changed names in 1.1.0, 1.2.0, 1.4.0 and the patch 1.4.2, each said under its version.

## Unreleased

To be 2.1.0, a minor version: nothing of 2.0.0 is removed or changed in meaning, and code written for it runs as it is. `npm run test:api` holds the types of both versions side by side. The pages of `docs/` have the detail behind each line.

### When you upgrade from 2.0.0

- **All of a doorbell's place is Cellar's.** `createDoorbell({ memory, at })` takes `doorbellBytes()`, 64, and uses four words of them where it used two: words of a host's own in the rest are written over. Two words a host laid out itself are used as before.
- **Every thread takes the new version at once.** The shared layouts have changed: an older build that opens a run's memory, or a newer one that opens an older run's, throws `WrongLayout`. Ask sizes anew where you place a primitive yourself (`identitiesBytes` and the others).
- **Serve all of `dist/`.** Loaded by URL, `cellar.min.js` imports more shared files than before, one of them only as a keeper is opened. A bundler needs nothing done.
- **There is no way back for a saved cache.** 2.1.0 reads the index 2.0.0 saved, and 2.0.0 reads none that 2.1.0 wrote.
- **A wait for memory can be longer.** A take, a `place` or a fault gave up after a second whatever was under way. It waits now while somebody makes room, 5 s for most, 30 s for one slow step, and is refused at once where nobody can give. `run.place(bytes, { wait: false })` does not wait.
- **Do not compare buffers.** A view of a memory that grew may lie over an earlier buffer of it, not over `memory.buffer`: ask `sameRun(a, b)`.
- **`run.limit` can be lower on a small disk.** Half of the disk's room counts for the page file, no longer all of it: it shows where the disk has less than four times the RAM.
- **Copies of `keeper.figures()` have no `entered`.** Read `figures.entered` itself.
- **A mark of `pages.placed` goes down to -(2^30 - 2^16)**, where it went to -(2^31 - 2^16): one below is a `RangeError`.
- **Give pages of `run.arena` back by `arena.give`.** `pages.retake(page)` answers false for them.
- **Worth doing:** pass `await keeper.openPageFile()` to `openFrames` as its `pageFile`. Frames put out through the keeper's own `evict` still work, but fill the disk with old copies.

### New

- **Frames at one constant.** `createMemory({ memory: { window } })` with `openFrames({ window: true })` puts each frame at its address plus `space.window.at`, so generated code looks nothing up ([Frames](docs/frames.md#a-window-every-frame-at-one-constant)). The places begin an eighth up the RAM, 128 MiB at most.
- **Frames in a row.** `space.map(from, length, { row: true })` takes pages one after another, and `space.inRow(from, length)` says whether a range lies so, for a thread's stack read across its frames' edges.
- **A page file of its own** that uses its room again: `keeper.openPageFile()`, and `client.pageFile` on another thread ([Cache](docs/cache.md#the-runs-page-file)).
- **Leaving and ending.** `run.leave(worker)` keeps the thread for another run; `run.endSpace(run.spaceOf(at), ...)` ends the frames of a process that was killed ([Memory](docs/memory.md)).
- **Places.** Names for a report (`run.place(bytes, { name })`, `pages.holderOf(page)`), spans that grow (`run.spans(bytes, { most })`), `run.growIfRoom`, `run.givesRoom(pageFile)` for a thread with no frames, a memory made at its full length (`memory: { whole: true }`).
- **What the cache keeps.** `need(name)` holds a body somewhere whatever room is wanted, `hotMost` bounds a prefix in memory, `memory: { cacheFloor }` keeps a part of the RAM for the cache.
- **The cache in small parts.** `savePart()` and `sweepPart()` do a bounded part of the work at a call. A body cut short by a power cut is found by its sum and not served.
- **Links and lending.** `link.pump({ words: true })`, `borrower.readBegun` for a part of a lend, and a copy in as many pieces as it needs (`MOST_PIECES` is deprecated and bounds nothing).
- **Waits for a loop.** `bell.waitOver`, `bell.turnThen` and a ring's `waitBellThen` and a link's `idleThen` go on with a function the caller keeps, and make nothing beside what the platform makes for a sleep ([Bell](docs/bell.md)).
- **Helpers.** `sameRun`, `copyWithinRun`, `zero`, `frameName`; in `advanced`, `viewsTo`, `savedBodyWhole` and `turning`.
- **For finding a fault.** `watchLeft: true` reports a thread that writes into memory it gave back. Refusals say what was free, who held the rest and how long the wait was; `pages.stands()` says it at any moment. `link.figures()` has how long its sends waited for room (`roomWaits`), `pages.figures()` the waits of a second and more (`longWaits`).

### Speed, memory and size

- **Parts load when they are used, and the whole has grown.** Bundled with code splitting (minified, before compression), `createMemory` starts with 231 KB; opening a keeper loads 79 KB more, and frames ended from outside or given room 63. In 2.0.0 `createMemory` with its keeper was 203 KB in one piece.
- **A memory with a window grows with its use.** The cache lies past the program, an eighth of what is held at the most, and moves on ahead of it; it lay at the far end of the RAM.
- **Memory is no longer than its use.** A small process had 109 MiB of length for 25 in use, and has 27. The cache gives back what a load left empty, small places share pages, and a stash costs nothing until it is used.
- **Room costs the cache less.** The keeper gives as it is asked, not at its next sweep; empty pages go first, then bodies are moved together, and only then does the least recently read body leave.
- **Fewer old buffers held.** Views of a memory that grew in 73 steps held 73 buffers of it, now one a doubling.
- **Small places are quick in a full run.** Past the first segment they take 0.14 to 0.6 of the time, a page reached for the first time half. Slower by 4 to 10 in a hundred are a fault and a map of frames that lie there already, and by 1.2 times a 300 KB put into a full cache that no frames cut up and a small place in a run with few: [every row](docs/benchmarks.md#against-200).
- **`loopLateness()`.** In a worker of WebKit's, how late its event loop came to its waits: the longest turn, the guarding timer's latest, and a wait that slept on though its word had moved.
- **A wait with a time leaves no timer in WebKit.** `Atomics.waitAsync` given one makes a timer of the engine's that a wake does not end: a game in Safari held 25,000 of them. A worker's deadlines there are Cellar's, with one timer for them all.
- **Spans whose steps grow.** `run.spans(bytes, { most, step })`: a page first, each step after it as long as all before it together, up to `step`, and each run filled to its last page: a step of 256 KiB took five pages for four of spans.
- **A turn in WebKit waits for no timer.** A worker's timer there comes only once no message is left to be read, so in a flood of them one turn (`turnThen`) stood 5 s. It is a wake's now, once in 8 ms a timer's or a message's to the thread itself, whichever is first.
- **A shared memory past 4 GiB that came by a message grows on the thread it came to.** With no kind written down there it was taken for a memory32, and the first look past its length threw a `TypeError`.
- **A wait makes nothing of its own, compiled well or not.** Past what `Atomics.waitAsync` makes, 113 bytes in Chrome, a wait on the event loop made 20 to 170 more, and a blocking one with servers some 500 in Node.
- **The cache keeps 16 MiB off a program's homes, not 64.** A program that grew no more left some 50 MiB of pages touched and free before it. One that maps 32 MiB or more at once waits a third longer for them in a full RAM.
- **Held bodies lie in few segments beside a window.** Each page more of them began a segment of its own there, hundreds in a long run, and each small body was looked for in them all.
- **Pages given back one by one cost the same each.** While a thread was inside its section, each unmap looked at every page still waiting: 16 MiB a frame at a time took 40 ms with 200 MiB waiting, 5 since.
- **A request wakes a thread asleep for something else.** A thread that serves a channel in its waits heard a request once a millisecond while it slept for a ring's room: 1.07 ms each, now 0.006. A ring of the doorbell a server is named by, as a link's ask is, wakes it too.
- **Slower than 2.0.0, for what it gives:** a range mapped again by 6 in a hundred, 10 ns for 16 frames, for a window in which code finds a frame with no table; a body of 300 KB put past the cache's budget by 7 in a hundred on a long run (3 us of 43), as empty pages go before bodies: the same RAM holds 353 of them where it held 259.
- **Less garbage.** A wait on the event loop makes 392 bytes where it made 1,217. An `ask`, a `tell`, a `pump` of named methods and a doorbell's `wait` with a time make nothing (304, 64 and some 200 before), and a `call` its promise alone. A place, a span, a lend copied out and a charge make nothing where they made 48 to 352, and a take of pages fills a record of its caller's (`pages.takeAt(page, length, into)`). A ring of records makes nothing however long it runs: past 1 GiB each record made some hundred bytes in Chrome, and each piece of a ring of bytes.

### Fixed

Threads that waited for ever, or far too long:

- a call answered behind a record that waited for room its own asker held;
- an event loop that stood while the other side of its link computed, for ever where that thread had ended: a side under `serve` no longer blocks to send;
- a keeper asked for pages faster than it answers, whose loop had no turn for anything else;
- a page that others took each time it was made: such a wait ends after 5 s;
- a lock whose holder had ended, a run of pages asked for and left, and threads of two spaces that each waited for the other's pages;
- a `journal.waitFor` past a record committed as it looked, and a wait in a worker of Safari's engine, which can lose a wake.

Data, and refusals with room there:

- a body lost where the disk refused its write as the next pack opened, or once the cache had filled its part of the disk;
- two threads that ended one space at once, which could write into another's pages;
- a fault at a home kept for another's run, which called itself until the stack ran out;
- a map answered `ok` near the commit limit, its page refused later;
- pages refused with the disk full or none, though frames of a mapped file or empty pages could be given, and an index that could not grow in a full memory;
- views of 2 GiB and more misread under Node 24, and `isUnmapped` true for a frame on its way out;
- the memory of an ended run kept by a closed ring or by `copyWithinRun`;
- `NoRoom` from `run.grow` past its page, where a plain `RangeError` was thrown, and the whole length in `LinkRecordRefused.length`.

## Before

2.0.0 and every version before it, as they were released: [CHANGELOG-2.0.md](https://github.com/bottlify/cellar/blob/main/CHANGELOG-2.0.md).
