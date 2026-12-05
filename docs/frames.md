# Frames - a virtual space over one memory

[Home](../README.md) · [Cache](cache.md) · [API](api.md)

A host whose addresses must stay put - an emulator's guest memory, a translator's generated code reading it - maps a virtual space onto the pages of one shared `WebAssembly.Memory` ([Pages](cache.md#pages-of-one-memory)) through a frame table, and lets cold frames go to the cache's page file. A host that names its data (a video editor's frames, decoded images) does not need any of this: it keeps bodies in the cache by name, `keep`s the ones it reads many times and says `coolNow` of the ones it is done with ([Cache](cache.md#reading)). Nothing at that level goes through a frame table.

## The table

One 32-bit entry per 64 KiB frame of the space (`FRAME_BYTES`), in a table that lies in the shared memory, every reader reading it: generated wasm, an interpreter, plain JS in any thread. An entry is the frame's delta - where its bytes lie less its virtual address, mod 2^32, a multiple of 64 KiB - and bits in its low half:

| Bit | Name | Meaning |
| --- | --- | --- |
| 0 | `FRAME_CHECK` | Take the slow path. An entry with it is never added to an address as it is: its delta is `deltaOf(entry)`. |
| 1 | `FRAME_SEAM` | The next frame does not follow this one physically: an access running past this frame's end takes the slow path. |
| 2 | `FRAME_CLOSED` | A page of the frame is closed by its owner. Always with `FRAME_CHECK`. |
| 3 | `FRAME_OUT` | The frame is in the page file. Always with `FRAME_CHECK`. |
| 4 | `FRAME_TRIMMED` | The frame was trimmed to learn whether it is used. Always with `FRAME_CHECK`. |

The reader's contract, exactly (`readPlace(table, nullFrame, address, isPageOpen)` is it for one address, answering a place, `'fault'` or `'real'`):

- **Fast path**: `(entry & 3) === 0` - the bytes are at `address + (entry & ~3)`. An entry without `FRAME_CHECK` carries no bit but `FRAME_SEAM`, so that is its delta. A reader that checks a window of bytes once through its first frame's entry finds a window crossing into a frame that is paged out, trimmed, closed or not next to it by the same test, as the frame before such a frame carries `FRAME_SEAM`.
- **Slow path**, `FRAME_CHECK` set. The delta is `deltaOf(entry)` (`entry & ~FRAME_ENTRY_BITS`), never `entry & ~3`: with `FRAME_CLOSED` or `FRAME_TRIMMED` in the entry that would be 4, 16 or 20 bytes off.
  - `entry & (FRAME_OUT | FRAME_TRIMMED)`: call the owner's `fault(frame)` and access again.
  - Unmapped (`isUnmapped`: `FRAME_CHECK` at the null frame): a real fault.
  - `FRAME_CLOSED` alone: the caller's own page check; where the page is open, `address + deltaOf(entry)`; where it is closed, the caller's fault.

The reasons stay in the entry so a slow path tells them apart where it is, with no call. An unmapped frame points at the null frame, one frame of the memory never written, so a slow path that reads anyway reads zeros, never another frame's bytes. A zero entry is a mapping (delta 0): a table is made whole, every frame unmapped, before anyone reads it.

`mapFrame(table, nullFrame, frame, physical, bits)` maps a frame (or unmaps it, `physical` -1) in the order readers rely on: the frame before it and the entry itself carry `FRAME_SEAM` while it changes, and the entry is stored last. `markSeams`, `markFrameClosed`, `deltaOf`, `readPlace` and `placeOf` (where an address lies, or -1 where its entry has `FRAME_CHECK`) complete the format. Writers of one table are serialized: `openFrames` writes under its lock, and a caller mapping a frame itself (a cached body mapped into the space) does so inside `frames.locked(work)`.

## The frames

```js
const pages = openPages({ memory, at: 0, first: 2, count: 1024 });
const quiet = openQuiet({ memory, at: quietAt, slots: 16 });
const space = openFrames({ memory, table, at: stateAt, nullFrame: 65536, pages, quiet,
    pageFile: { evict: (name, view)=>keeper.evict(name, view),
        restore: (name, view)=>keeper.restore(name, view), drop: name=>keeper.drop(name) } });
space.map(0x400000, 0x100000);                    // 16 frames, zeroed pages, one run where it can
const pieces = space.view(0x400000, 4096);        // pinned; bytes where they lie
space.release(0x400000, 4096);
```

Every thread that maps, reads or faults opens the frames the same way over the same memory, a shared one (one not shared is refused: its buffer is detached by a grow). At open the parts are checked to lie apart in it - the pages' account and quiet's words in this memory, the frames' state over neither the table, the account, quiet's words nor the pages handed out, the table a view of the memory - and a host's mistake there is a `RangeError` naming what overlaps, not another part's bytes written over: a frame's state, the pins on it, its generation, the pass it was trimmed at and the page that holds it lie in the memory (`framesBytes(count, pages.count)` at `at`), changed with Atomics under one lock word that is never held over a wait or the disk, and so does the work that waits for quiet: no thread keeps any of it in its own heap. The lock is a spin without a pause: its holder only stores a few words. `pageFile` is this thread's way to the page file: a keeper's own calls on its thread, or a [remote keeper](remote.md) whose pages are this memory on another (`evict: (name, view)=>client.evict(name, view.byteOffset, view.length)`, and so `restore`; `answerKeeper({ pages: memory })`). A cold frame is a keeper body, put out and read back by name.

| Call | Behaviour |
| --- | --- |
| `map(from, length)` | Backs the frames of the range not backed yet with pages, zeroed; a range lies in one run of pages where it can (after the page of the frame before it, else any run). |
| `unmap(from, length)` | Unmaps the whole frames at once, gives each page back once no thread holds its old delta (`quiet`), drops a copy in the page file. False, nothing changed, where a frame is pinned. |
| `fault(frame)` | The slow path's call for a frame whose entry has `FRAME_OUT` or `FRAME_TRIMMED` (`readPlace` answers `'fault'`); a frame with `FRAME_CLOSED` alone is the caller's own page check, and `fault` answers it `real`. Trimmed: marked used, no disk. Paged out: read back and mapped. Being written or read by another thread: waited for. Answers `ok` (access again), `real` (not backed here, or only a page its owner closed: the caller's fault), `later`, `failed`. |
| `pin(from, length)`, `release(from, length)` | A pin reads a frame back first where it is out, so a pinned frame is always resident; it is never trimmed, evicted or unmapped until released. Any thread releases a pin any other took (a buffer lent to a GPU worker). A release of a frame with no pin is refused and counted (`badReleases`); pins never released show (`pinned`, `pinsNow`). |
| `view(from, length)` | Pins the frames of the range (reading back those out) and answers its bytes where they lie: an array of pieces, `Uint8Array`s over the memory - one where the frames follow one another in it, else one a run - never a copy; or the answer that is not `ok` (`later`, `failed`, `real`). A host API that takes a typed array (`VideoFrame.copyTo`, `GPUQueue.writeTexture`) takes a piece, `pieces[0]`, never the answer itself. With `debug` each piece is a `Proxy` (the array is plain), which those APIs refuse. Valid until `release(from, length)`. |
| `where(address)`, `runEnd(address, end)` | For a range pinned: where an address lies in the memory, and where the run of pages that follow one another from it ends, read without the lock and making nothing - a pinned range read piece by piece in place (a [lending](lending.md)'s borrower). Of a frame not pinned the answer means nothing. |
| `pageIn(from, length)` | The owner's word that a range will be needed: frames out are read back now (in one run where they can be), not pinned. |
| `evictNow(from, length)` | The owner's word that a range will not be needed soon: its resident frames not pinned go out now. |
| `discard(from, length)` | The owner's word that a range's contents may go now: `evictNow` with nothing written. Each frame not pinned lets go of its page (given back once quiet) and of its copy in the page file; a write of it going on is stale and drops what it wrote, a read going on is stale. The frames stay mapped with no page: the next access backs each with a zeroed page through `map`'s own way. A pinned frame is kept (`discardPinned`). Answers how many went (`discarded`). |
| `offer(from, length)`, `reclaim(from, length)` | An offer makes a range's frames the first room is made from, their contents let go of with nothing written (as a body that can be made again leaves the cache). `reclaim` takes them out of the offer and answers false where a frame's contents went meanwhile (`reclaimedLost`): it reads zeros. An access to an offered frame before `reclaim` is the owner's error: it reads the contents or zeros. `reclaim` answers for offers only: a frame `discard`ed and never offered reclaims true and reads zeros - a discard has no undo. `offeredNow` counts the frames offered, `takeableNow` those room can be made from now (resident and not pinned): making room looks for no more than that many, so an offer taken and never reclaimed costs it nothing. |
| `trim(limit)` | A pass: the next `limit` pages of the RAM from the clock's hand looked at (the RAM's at most, whatever the space), each resident frame not pinned among them marked `FRAME_TRIMMED`. The next access to one faults softly and says it is used. |
| `evictCold(limit)` | Up to `limit` frames trimmed at an earlier pass and not used since go out, oldest first; the RAM's pages looked at once. |
| `settle()` | Does the work that waited for quiet and may be done now, whichever thread asked for it: pages given back, and frames written out where this thread has a page file. Answers how much of every thread's still waits. |
| `figures()` | Read from counters in the memory, the same on every thread, with no scan: frames resident, evicting, writing, on the disk, being read back, pinned; the counts of maps, frees, pins, trims, touches, evictions, pages out and in, cancels, stale work, failures, and `looked`, the pages the clock and `evictCold` looked at. |

`later` says room is on its way and this thread can finish it: an eviction waits until no thread holds an old delta, a page waits to be given back, or a frame is being written or read by a thread at work. A thread inside its own section holds its own evictions back too (its slot is among those the quiet waits for), so it leaves the section, `settle`s and asks again. A thread without a page file is not told `later` for a frame waiting to be written out, which only a thread with one can do. A `later` that does not end is a thread that ended and was not said gone (below): `figures().heldBy` names the one inside a section, `writing`, `restoring` and `lockedBy` what an opening held. `failed` says it cannot be done: no page free and nothing that can be evicted (every frame pinned), the page file refused a read, or a frame another thread had busy did not come back in 30 s. Each is counted.

Contents that go - discarded, or offered and taken - read as zeros afterwards: Cellar's contract, where a system that leaves them undefined allows any.

## Use without an accessed bit

Wasm has no accessed bit, so the frames learn use as a system without one does: a clock's hand goes round the RAM's pages, each saying which frame it holds, and sets `FRAME_CHECK` on the frames it passes (`FRAME_TRIMMED`); the first access to one takes the slow path, whose `fault` clears it. A frame the hand finds still trimmed was not used since. `trim` moves the hand without evicting; `evictCold` takes the frames trimmed at an earlier pass, oldest first; and when a page is needed and none is free, the hand goes round at most twice - the first lap trims what the second evicts - and, where every frame was used again meanwhile, a third lap takes any resident frame not pinned. What the frames do scales with the RAM, never the space: the hand, trims, evictions and the work waiting for quiet walk the pages, the states are counted as they change, and the lock is held for one frame at a time, never over a walk.

## Quiet

Generated code keeps a frame's delta in a local for as long as a region runs, and writes through it. So an eviction unmaps the frame at once - every reader from then on takes the slow path - and writes its bytes out only once every thread that was inside a section has left it: a region running on writes the page nobody has been given yet, and the write goes out with it. `openQuiet({ memory, at, slots })` keeps an era and one word a thread in the memory (`quietBytes(slots)`): a thread `join`s for a slot, `enter`s before it reads deltas it may keep (its word says the era it entered at) and `leave`s when it holds none, `part`s when it ends - or, for a thread that ended without (below), whoever owns it parts its slot. Whoever changes a mapping takes a `ticket()` after the change is stored, which moves the era on, and keeps it in the memory beside what waits on it - a page to give back, a frame to write out. `passed(ticket)` is true once every thread inside a section entered at the ticket's era or later; any thread asks it, so the first thread that settles after the quiet does the work, not only the one that asked, which may have ended. An access to a frame whose eviction still waits takes it back (`cancelled`) - its page is still its own. A generation per frame makes an eviction or a restore that outlived a free, a remap or a cancel do nothing (`stale`), its page given back.

A thread blocked in `fault` while another reads the frame back still serves what it serves ([Bell](bell.md#serving-while-waiting)): the keeper's thread waiting on a worker that faults is the case it is for. The keeper's own thread touches frames only through `pin` or `view`.

## A thread that ends

A worker terminated in the middle of its work cannot say what it held, so whoever owns it says it for it, from its `exit` event, as `Keeper.writerGone` is said for a writer. The host keeps each worker's quiet slot and its opening's `frames.id` (its pages' opening's id, `Pages.id`), and when it ends calls:

- `quiet.part(slot)` - a thread that ended inside its section held back every ticket taken since it entered: no page was given back and no frame written out, and making room answered `later` for ever. Parted, the tickets pass and the next `settle` of any thread does the work. Until then the figures name it: `figures().heldBy` lists the slots that hold back the oldest work waiting, and by how many eras.
- `frames.gone(id)` - what the opening held, wherever it stopped: a thread ends between any two of its stores, so the frames are made whole from their own words. Each frame's state and the page each page records are the truth, and a page is always a frame's, on its way back (`P_GIVE`, a give named by its giver while it is made, finished by `gone`), or the account's - never none, never two. A frame whose page went is finished (an unmap or an eviction cut short); one whose page is still its own is mapped as its state says; a frame it was writing out is mapped again from its page, or on the disk where the write was done; one it was reading back is on the disk again, its page given back once quiet; and the table's seams and every count (the states, the pins, the pages on their way back) are made again from the words. The frames' lock, where it died holding it, is broken (`lockedBy` names the holder, `locksBroken` counts it). Then the account (`Pages.gone`): the grow lock it held, the pages it took that the frames do not record given back, and its hints and counts made again from its words. Its cost is O(frames + pages): it walks every frame's words and every page's under the frames' lock, so every frame operation of every thread waits for it. 3 to 10 ms for 32 768 frames (a 2 GiB space) on the machine this was measured on; at the most one space holds, 65 536 frames (4 GiB), that is about 6 to 20 ms (scaled, not measured). A million frames is no one space - a space holds 65 536 at most - but sixteen, and a gone walks each under its own lock, so one space's operations wait for its own walk only. It is as rare as a thread that ends. Until then a frame the opening was writing or reading stays `writing` or `restoring` in the figures, and a thread that waits on it is answered `failed` after 30 s (`waitTimedOut`), the frame left as it is.
- Its pins, which nothing names an owner of: a pin is lent to another thread and let go of by it (a buffer a GPU worker reads), so whose it is is the host's to know, as it keeps the loans its threads made. The host lets go of the dead thread's pins (`release`); `figures().pinsAtGone` shows the pins left when it was said gone, `pinsNow` those still held.

A thread that ends inside `gone` itself leaves what it was repairing to be repaired again: `gone` of that thread, then `gone` of the one it was saying gone (each is whole from the words, whatever was done of it before).

`figures().pages` says what the pages' account holds the same way: the grow lock's holder, the locks broken and pages given back for openings gone, and the pages taken and not placed now.

## Failures and what is not checked

A disk that refuses or throws while a frame is written out leaves the frame mapped again, its bytes whole (`evictFailed`); one that cannot read a frame back leaves it out (`restoreFailed`, `failed`). A thread without a page file evicts nothing and reads nothing back; a frame out freed there leaves its copy (`undropped`).

A view kept after its `release` reads whatever the page holds next: nothing in a plain `Uint8Array` can say it was released. `openFrames({ debug: true })` hands out views revoked at their release, so a use after it throws: each view is one pin, and a `release(from, length)` made on the thread that took the views revokes the oldest view of that range still out (two views of one range, one release: the first is revoked, the second still reads), so a plain `pin` of the same range released first revokes the oldest view too, and a release made on another thread revokes none here; such a view is a `Proxy`, which host APIs that take a typed array (`VideoFrame.copyTo`, `GPUQueue.writeTexture`) refuse, so it is for JS-side checks. What is always checked: a release without a pin, an unmap of a pinned frame, and every pin still out, in `figures()`.
