# Frames - a virtual space over one memory

[Home](../README.md) · [Cache](cache.md) · [API](api.md)

A host whose addresses must stay put - an emulator's guest memory, a translator's generated code reading it - maps a virtual space onto the pages of one shared `WebAssembly.Memory` ([Pages](cache.md#pages-of-one-memory)) through a frame table, and lets cold frames go to the cache's page file. A host that names its data (a video editor's frames, decoded images) does not need any of this: it keeps bodies in the cache by name, `keep`s the ones it reads many times and says `coolNow` of the ones it is done with ([Cache](cache.md#reading)). Nothing at that level goes through a frame table.

## The table

One entry per 64 KiB frame of the space (`FRAME_BYTES`), up to 2^20 frames (`FRAMES_MOST`, 64 GiB), in a flat table that lies in the shared memory, every reader reading it: generated wasm, an interpreter, plain JS in any thread. An entry is the frame's delta - where its bytes lie less its virtual address, mod 2^(8 * width), a multiple of 64 KiB - and bits in its low half. Its width is the contract's one modifier, and it follows the memory, not the space (`entryBytesFor({ address, pagesEnd })`, the one rule; `frames.entryBytes` says it, and a translator chooses its reader by it):

- **4 bytes** (`Int32Array`, `Uint32Array`) where every page the frames hold lies below 4 GiB: a memory32, or a memory64 whose pages end there. A space larger than 4 GiB keeps it: its delta is mod 2^32 of the address's low 32 bits, so a 12 GiB space over 4 GiB of hot RAM reads as a 4 GiB one does. **A space past 4 GiB needs no memory64 at all**; only hot RAM past 4 GiB does ([Memory](memory.md)).
- **8 bytes** (`BigInt64Array`) where a page may lie past 4 GiB: hot RAM of a memory64 past 4 GiB. The delta is signed, the same bits in its low 16.

A larger space than 2^20 frames would need a sparse table, a second load on every access (a directory of tables measured +0.6 to 1.1 ns an access in cache, +3 to 4 ns missed, against a flat table's): the table is flat, and a sparse one is the step a guest that needs more would take.

| Bit | Name | Meaning |
| --- | --- | --- |
| 0 | `FRAME_CHECK` | Take the slow path. An entry with it is never added to an address as it is: its delta is `deltaOf(entry)`. |
| 1 | `FRAME_SEAM` | The next frame does not follow this one physically: an access running past this frame's end takes the slow path. |
| 2 | `FRAME_CLOSED` | A page of the frame is closed by its owner. Always with `FRAME_CHECK`. |
| 3 | `FRAME_OUT` | The frame is in the page file. Always with `FRAME_CHECK`. |
| 4 | `FRAME_TRIMMED` | The frame was trimmed to learn whether it is used. Always with `FRAME_CHECK`. |

The reader's contract, exactly (`readPlace(table, nullFrame, address, isPageOpen)` is it for one address, answering a place, `'fault'` or `'real'`; an address is a number, past 2^32 in a space larger than 4 GiB):

- **Fast path**: `(entry & 3) === 0` (of its low 32 bits) - the bytes are at `address + (entry & ~3)`, mod 2^32 at 4 bytes and mod 2^64 at 8. An entry without `FRAME_CHECK` carries no bit but `FRAME_SEAM`, so that is its delta. A reader that checks a window of bytes once through its first frame's entry finds a window crossing into a frame that is paged out, trimmed, closed or not next to it by the same test, as the frame before such a frame carries `FRAME_SEAM`.
- **Slow path**, `FRAME_CHECK` set. The delta is `deltaOf(entry)` (`entry & ~FRAME_ENTRY_BITS`), never `entry & ~3`: with `FRAME_CLOSED` or `FRAME_TRIMMED` in the entry that would be 4, 16 or 20 bytes off.
  - `entry & (FRAME_OUT | FRAME_TRIMMED)`: call the owner's `fault(frame)` and access again.
  - Unmapped (`isUnmapped`: `FRAME_CHECK` at the null frame): a real fault.
  - `FRAME_CLOSED` alone: the caller's own page check; where the page is open, `address + deltaOf(entry)`; where it is closed, the caller's fault.

As a translator emits it, `$a` the guest address, `$e` a local, `$table` the table's place, an access of 4 bytes:

```wasm
;; 4-byte entries, a 32-bit guest (i32 address), RAM a memory32: 2 loads.
local.get $a  i32.const 16  i32.shr_u  i32.const 2  i32.shl
i32.load offset=$table  local.tee $e
i32.const 3  i32.and  br_if $slow
local.get $a  local.get $e  i32.const -4  i32.and  i32.add
i32.load

;; 4-byte entries, a 64-bit guest (i64 address), RAM a memory32: the same, its index
;; and its sum on the address's low 32 bits.
local.get $a  i64.const 16  i64.shr_u  i32.wrap_i64  i32.const 2  i32.shl
i32.load offset=$table  local.tee $e
i32.const 3  i32.and  br_if $slow
local.get $a  i32.wrap_i64  local.get $e  i32.const -4  i32.and  i32.add
i32.load

;; 8-byte entries, RAM a memory64 past 4 GiB: one aligned 8-byte load (a 32-bit guest's
;; address made i64 first, i64.extend_i32_u).
local.get $a  i64.const 16  i64.shr_u  i64.const 3  i64.shl
i64.load offset=$table  local.tee $e
i32.wrap_i64  i32.const 3  i32.and  br_if $slow
local.get $a  local.get $e  i64.const -4  i64.and  i64.add
i32.load
```

Each is two loads, the entry's and the access's. Measured per access, random over 64 frames in cache and over 16 MiB of 256 frames missed (Chrome 158, Node 24.22; medians of 7 alternated runs on a loaded 4-core VM): the first 2.15 and 7.26 ns, the second 2.23 and 7.67, the third 1.66 and 8.76; a load with no table at all 1.30 and 4.82.

An 8-byte entry is read whole, never by halves: generated code's `i64.load` on an aligned entry, which x64 and arm64 make in one access, and JS's `Atomics.load` of the `BigInt64Array` (`frameDelta`, `frameAt`; its bits alone from the low half, `frameBits`). So a JS read of a wide entry's delta allocates a `BigInt` (made a number at once); that is accepted: only a memory64 host past 4 GiB has wide entries, and the JS readers - a view, a fault, the frames' own walks - are not the translator, whose generated code reads the entry with `i64.load` and allocates nothing. A writer's walk of the seams compares the halves as words, as writers are serialized. A reader whose two loads straddled two remaps of a frame would take the high half of one mapping and the low of another, even reading the low twice: the ordering gate tore 847 such places in 3 s before JS read it whole. A writer whose high half changes sets `FRAME_CHECK` and `FRAME_TRIMMED` on the low half first, then the high, then the low last (`mapFrame`), so at every moment an entry is whole or says to call the owner and access again. The ordering gate's wide table case (`src/ordering.cases.fixture.js`) races a writer remapping against readers in JS and in wasm, with its matched control and a mutant that stores the high half before `FRAME_CHECK` (killed on x86 too: the tear needs no reordering); it is what holds this on the processors CI has.

The reasons stay in the entry so a slow path tells them apart where it is, with no call. An unmapped frame points at the null frame, one frame of the memory never written, so a slow path that reads anyway reads zeros, never another frame's bytes. A zero entry is a mapping (delta 0): a table is made whole, every frame unmapped, before anyone reads it.

`mapFrame(table, nullFrame, frame, physical, bits)` maps a frame (or unmaps it, `physical` -1) in the order readers rely on: the frame before it and the entry itself carry `FRAME_SEAM` while it changes, and the entry is stored last. `markSeams`, `markFrameClosed`, `deltaOf` (a 4-byte entry's, or an 8-byte one's low half), `frameBits`, `frameDelta`, `frameAt`, `isUnmapped(table, frame, nullFrame)`, `readPlace` and `placeOf` (where an address lies, or -1 where its entry has `FRAME_CHECK`) complete the format, at either width. Without the writers' lock use `isUnmapped`, `readPlace` and `placeOf`, which weigh an entry's bits and place of one read: the bits of one call and the place of another may be of two mappings. Writers of one table are serialized: `openFrames` writes under its lock, and a caller mapping a frame itself (a cached body mapped into the space) does so inside `frames.locked(work, a, b, c)` (`work(a, b, c)` under the lock, let go of however it ends; a hot caller passes its values as arguments to a function made once, and makes no closure). Every section of the frames goes through it, so a throw inside - the account's lock held by a live thread, `LockHeld` - never leaves the frames' lock held; a test refuses a bare `lock()` past it.

## A window: every frame at one constant

A space opened with `window: true` over a run that has one (`createMemory`'s `window`,
[Memory](memory.md)) has a home for each of its frames below `space.window.bytes`: guest address `a`
lies at `space.window.at + a`, or its frame is not backed. Code that reads the space adds the constant
and reads no table. One space has the window at a time, until it ends; `space.window` is null, for the
space's life, where another has it or the run has none. Frames past the window lie anywhere, by the
table, which says the same places for those in it.

The word at `space.windowStateAt` says how the window may be read. It rises, and falls to 0 by the host's
word alone (`becomeWhole`):

| State | A plain access to a home | |
| --- | --- | --- |
| 0 | right | nothing of the space goes from its page: no trim, no page-out, no frame lent or with no page. `map` gives the pages at once (`deferred` is not taken), `source` fills its frames before it answers (`later`: ask again), `discard` clears in place, and a full RAM refuses a map, but with flags (below) |
| 1 | right where the page's flag is clear | the RAM ran short, so frames may be away, on the disk or trimmed; or a frame lies on another page than its home, as below. Nothing goes for being idle still |
| 2 | wrong | the space ends; or, without flags, the window is given up for good where a frame cannot have its home. The table alone says where a frame lies |

A window's frames go for want of RAM only where its readers can tell: `window: { flags: { at, bit } }`
names a byte a 4 KiB page of the space, in the run's memory, and one bit of it for Cellar. At the first
want no other page answers the word rises to 1, those inside a section are waited for, and frames go then
as any space's: the bit is set in the frame's 16 bytes before its entry says it is out, and cleared
after its bytes are back at the same home. A reader tests the bit before an access, calls
`fault(frame)` where it is set and accesses again. The other bits are the host's; both sides write by
atomic `or` and `and`. With no flags, or no page file on any thread, a full RAM refuses.

A page has one home. The first `share` of a range leaves it there; a frame given that page as its second
address (`share` of a handle), and one whose own home another space still holds, lie elsewhere: the word
rises to 1, those inside are waited for (`share` answers null, a map `later`), and the frame's flag says
away for as long as it is so. `fault(frame)` answers `ok` there and the flag stays: the reader takes that
access by the table. A private copy, or the frame unmapped and mapped anew, has the home once it is free.

`source(from, length, source, { late: true })` leaves its frames unfilled in a window at 0 too, for a file
too large to be read whole: the word rises to 1 first (`later` while a reader who does not know is inside,
the calling thread's own section among them), and each frame is flagged until its first fault fills it.

`window: { flags, starts: 'away' }` begins at 1: a `source` answers with its frames flagged and not
filled, and each is filled at its first fault or by a host's own in the background. `space.becomeWhole()`
then puts the word to 0 where every frame mapped lies filled on its page, and answers false, with
nothing changed, where one does not. The word rises after it as before. `becomeWhole({ bring: n })`
reads back up to `n` frames paged out first, where they are all that is away and the RAM has 16 MiB
more free than they take.

`window: { table: true }` is for readers that read the table at every access and gain by their frames
lying in order: each frame has its home, and trims, page-outs, deferral, lending and `detach` are as in
any space. A frame whose home is not to be had yet lies elsewhere, as the table says. The state word is 1
and no flag is kept: it is not a window to read by a constant.
In a run with no window such a space's frames lie at one constant too, a quarter of the RAM up, as far as
those places are free: a preference, which keeps no page from anybody, and `space.window` is null.

`space.windowViews` holds this thread's views that begin at the window (`u8`, `i32`, `f32`, `view` and
the rest), made once, null for a reader of the table: a
host's own code indexes them by the guest address. The sum of an address and `window.at` is past 2^30,
which a browser's engine keeps as a number on its heap wherever it is stored or handed on.

`window: { most }` gives homes to the frames below that many bytes alone: a page a system keeps near 2 GiB
lies outside then, by the table. The memory grows to a home as its frame is mapped. The word at
`space.windowTopAt` says how many frames' homes it reaches, moved after it grew and never down: an access
below it never traps, one past it may, so code compares with it and leaves to its host past it.
`space.windowViews` are as long as the top, and other ones once it rose. `space.raiseTop(bytes)`, as a program
reserves addresses, has others keep out of those homes and the cache move out ahead; it grows nothing.

A home is a page of the RAM, and others may be on it when its frame is mapped. The cache's bodies are moved
out of the way, waited for 8 ms at most (`figures().homeWaits`, `homeWaitUs`, `homeWaitMostUs`); a page
of the space's own on its way back is waited for. What stays - a body being read or lent, held memory, a page
of the run's own, a frame of the space astray there - leaves the frame astray, as a page given a second
address: elsewhere, flagged, the word at 1; no map is refused for it. It is moved home by a later `settle()`
once the home is free (`wentHome`), its flag cleared, and the host has the word fall by `becomeWhole()`.
A home the cache has is asked of it, one at a time, and after one that stays its twice as late each time,
2 s at most: memory held there (`hold`) may stay for good. With a few frames astray, 16 at most, a body with
nowhere to go is let go of for one, as the window is whole once they are home. With more, bodies are only moved,
and in a RAM with no pages to spare none is asked for: a frame is read where it lies.
`figures().away` counts the frames astray now by who has their homes: `frames` of a space, the `cache`, pages
`placed` for good, pages `taken` and not said what for, and `free` ones, which go home next.

A reader loads the word after it entered `quiet`, once a section, and what it says holds until it leaves:
before a frame leaves its home the word has risen and every section entered before has ended. An
access to a frame not backed is the reader's to stop: no fault comes of it, and the bytes there may be
what was freed. A frame freed and mapped again has its home at once, zeroed, with no wait for the readers
of the old bytes. `detach` is refused for a frame with a home.

## Reading a run with one delta

`space.layoutEpoch()` loads a signed 32-bit word at byte `space.layoutEpochAt`
in the shared memory. Generated code can use an aligned `i32.atomic.load`.
This word belongs to one space. The separate `epoch()` follows pins across detach.

1. Enter quiet before reading the word. An odd value means a writer is editing
   the table. Use the ordinary table path or retry later.
2. For an even value, check the whole range once. Require every frame to have
   `FRAME_CHECK` clear and the same full delta. Check `FRAME_SEAM` on each
   boundary an access can cross. Keep the range and the delta only if a second
   load of the word gives the same even value.
3. Within those bounds use address plus delta at the table's width. A writer
   may start immediately after the check. Quiet keeps the old pages valid
   until the reader leaves. Never extend an access past the checked end.
4. Drop the right to use the delta at every quiet point. After entering again,
   revalidate the cached range by comparing its even word before use. Rebuild
   on a mismatch. Discard the cache on space replacement or if 2^31 edits
   could have passed since validation, as the word wraps.

A table edit turns the word odd before its first store and even again under
the lock after its last store. This covers mapping, unmapping, page-out,
restore, trimming and touching, loans, detach and changes to shared mappings.
A batch under one lock can count once. Repair and a host's `space.locked`
also invalidate the word, even if they make no change. Make **all** host
table writes, including `markFrameClosed`, inside that call. Check any
permissions outside the table separately. The word grants no pin.

## Reading placement

`frames.kindOf(frame)` takes a frame index. It reads the current state without
locking, pinning or faulting. It returns `own` for a resident page held by the
space, `lent` for a cache loan, `shared` for an alias and `unknown` otherwise.
A concurrent change can separate this sample from a table read. Never use
the result to decide whether an access is safe.

`frames.audit(named)` checks the table against the frames' own state under the
lock: a resident frame must map its page, unflagged out, on a page it owns; any
frame away (evicting, written, on the disk, restoring, zero) must be unmapped or
flagged out with a check. It returns how many it checked, how many disagree, and
the first `named` of those (8 by default). Such an entry reads another frame's
bytes or a page given back, so a sound table has none.

In `figures()`, `mapped` includes `zeroFaults`, the pages actually placed for
faults on zero frames. Subtract them to count pages placed by map. `filled`,
`pagesIn` and `lent` count source fills, disk reads and loans. `alternatePages`
counts successful alternate takes and `fallbackPages` counts pages taken one
at a time after the placement search failed. Takes include pages later
returned unused. These are cumulative 32-bit counters across openings of a
space. Current loans and aliases are `lentNow` and `shared`.

## Placement

When a request starts on a free frame, placement first tries the whole
run at that frame's last page. Unmapping leaves the page number in the
frame record. It reserves no memory. The usual page claim and clearing
rules still apply.

A space remembers a preferred page delta per 256 virtual frames. It next tries
this place for the whole request, then the page after its resident neighbour.

In an account without homes the first is tried only inside the length the
memory has: an engine that writes every page a memory grows by has its whole
length in use. Where neither is free a range far from any other takes the
lowest free pages, so frames far apart in their addresses lie side by side.
A row that met another's page goes on where 64 pages are free, or 32, inside
the length first: a host reads frames in a row as one view, and copies those
that lie apart. Single faults in any order beside another space may each lie
apart.

In an account with homes, a new extent of a space that has none starts
beside them. A single page that missed these choices can still follow its
group of 32 virtual frames. Try its saved alternate base plus its offset in
the group. If that fails, take just that offset in a free word of the account
bitmap and remember the base. Prefer a word outside the old extent so this
fault does not displace another. This leaves room for faults in any order
even if a peer occupied the old extent. The other 31 pages remain free. The
search can read one word per 32 pages of the account. Both paths fall back to
any free run, then single pages. Mapping, re-backing and reading back use the
same search.

Hints reserve no pages. The account can give a hole to any taker and the
space never evicts to get a particular delta. Growth can reach a higher
page sooner. A loan uses the body's actual page, a shared binding uses the
original pages and detach leaves pinned bytes where they were. A trim can
set checks and seams without moving any page. The head adds one word per
extent, one for the next extent, one for the layout epoch and one per
group of 32 frames where alternate placement is enabled. Size it with
`framesBytes` and use the same layout on every thread.

## The frames

```js
const pages = openPages({ memory, at: 0, first: 2, count: 1024, identity });
const quiet = openQuiet({ memory, at: quietAt, slots: 16, identity });
const space = openFrames({ memory, table, at: stateAt, nullFrame: 65536, pages, quiet,
    pageFile: await keeper.openPageFile() });     // the run's page file (Cache)
space.map(0x400000, 0x100000);                    // 16 frames, zeroed pages, one run where it can
const pieces = space.view(0x400000, 4096);        // pinned; bytes where they lie
space.release(0x400000, 4096);
```

Every thread that maps, reads or faults opens the frames the same way over the same memory, a shared one (one not shared is refused: its buffer is detached by a grow). At open the parts are checked to lie apart in it - the pages' account and quiet's words in this memory, the frames' state over neither the table, the account nor quiet's words, the table a view of the memory - and a host's mistake there is a `RangeError` naming what overlaps, not another part's bytes written over. The state and the table may lie in pages the account handed out, so each process of a run keeps its own in a range it takes, with no reserve at the memory's head to cap how many there are: every page under them must be taken and placed (the account's PLACED word) and recorded by no frame of this space, or the open is refused naming the page. The frames never evict, trim, hand out or give back such a page - the clock, a room made, a discard and a repair walk only the pages a frame records, and the account's `gone` frees only pages the dead opening took and never placed - and never gives one back: they are the host's, given back by it once the space ended (`close({ end: true })`). A frame's state, the pins on it, its generation and the page that holds it - four words - lie in a state page of the account, one a chunk of 4096 frames (256 MiB of the space), taken from the account as the chunk's first frame is mapped or given a source and kept until the space ends ([State pages](#state-pages)); the head at `at` (`framesBytes({ count, pageCount: pages.count })` long) keeps the counts, the chunks' directory, four words per account page (owner, return ticket, trim pass or body record, and lend count or pending leave). A shared page cannot be trimmed. Its owner word holds a group tag and its trim word holds a reference count or quiet ticket. The head also keeps a bit a page for those waiting for quiet - given back, or their frame being put out - with a bit a word of those over it: a settle walks the pages waiting, never every page of the RAM, so an unmap of one frame costs what it gave. All of it is changed with Atomics under one lock word that is never held over a wait or the disk, and so does the work that waits for quiet: no thread keeps any of it in its own heap. The lock is a spin without a pause: its holder only stores a few words. A holder fenced or gone is repaired on the way, as `gone` would, and a live one past `GONE_BOUND_MS` is `LockHeld` ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence): one lock for the frames, the account and the places). `pageFile` is this thread's way to the page file: a keeper's own calls on its thread, or a [remote keeper](remote.md) whose pages are this memory on another (`evict: (name, view)=>client.evict(name, view.byteOffset, view.length)`, and so `restore`; `answerKeeper({ pages: memory })`). A cold frame is a keeper body, put out and read back by name.

| Call | Behaviour |
| --- | --- |
| `map(from, length, { deferred })` | Backs the frames of the range not backed yet with pages, zeroed; a range lies in one run of pages where it can ([Placement](#placement)). Charged on the account first, all its frames at once: `failed`, nothing backed, past the commit limit (`overCommit`, [Commit](#commit)). With `deferred: true` the frames are backed and charged as before and given no page: each gets its zeroed page at its first access, the fault a frame backed with no page takes - the one a discarded frame takes - as Windows charges `MEM_COMMIT` at once and gives a page at its first touch. A thread's stack, committed whole and touched at its top, holds the pages it touched ([Commit](#commit)). |
| `source(from, length, source)` | Backs the frames of the range with a source (`FrameSource`: `fill`, `writable`, and `body` where its bytes lie in the cache), mapped with no page, each filled by it on its first access ([Sources](#sources)) or mapped onto the body it lies in ([Frames on bodies of the cache](#frames-on-bodies-of-the-cache)). Every opening gives the range its own source: where the range is not mapped the call maps it, where it is backed by a source already it gives this opening its source there; else `failed`, nothing changed (`refused`). A clean frame charges nothing; one the program may write is charged at its fill ([Commit](#commit)); `later` or `failed` where no state page could be had. |
| `own(from, length, { past, refusal })` | The frames of a source's range made their program's own, as a write makes a page of an image a private copy (the program made it writable, `VirtualProtect`): each one filled and clean is put out to the page file from now on, never let go of with nothing written, and each one not filled yet, being filled now, or filled again after a `discard`, is filled as its own, whatever `writable` says - until it is unmapped. A frame its program's alone already, or no source's, is left as it is. Answers how many were made so (`owned`): none where the commit limit has no room for them (`overCommit`; -1 with `refusal`, told apart from nothing to do), but with `past`, for a write that is made whatever is answered, they are charged over the limit. Each frame is looked at first with no lock (its state word, one load), and the frames' lock is taken only where one is to change, looked at again under it: a host makes its own every range it writes, nearly always one owned already or no source's, at the cost of a load a frame. |
| `sourceOf(address)` | The source the frame at `address` is backed by, with the range this opening was given it for, in bytes - `{ source, from, length }`, what its fills read from - or `null` where the frame is no source's (its state word says so, whatever this opening was given before) or this opening was given none for it. A look with no lock: a frame unmapped meanwhile may be answered as it was. A host keeps no record of its own of which ranges are sourced. |
| `unmap(from, length)` | Unmaps the whole frames at once, gives each page back once no thread holds its old delta (`quiet`), drops a copy in the page file; a source's range is no longer its (this opening forgets it). False, nothing changed, where a frame is pinned. |
| `fault(frame)` | The slow path's call for a frame whose entry has `FRAME_OUT` or `FRAME_TRIMMED` (`readPlace` answers `'fault'`); a frame with `FRAME_CLOSED` alone is the caller's own page check, and `fault` answers it `real`. Trimmed: marked used, no disk. Paged out: read back and mapped. A source's frame not filled: filled from it and mapped. Being written or read by another thread: waited for, or `later` (counted) on a thread that may not block. The reader claims the frame before calling the source or looking up a cache body. A nested fault on that frame by the same thread gets `later` immediately. A refused lend keeps the claim through the fallback fill. If the lock blocks rollback, the same opening finishes it on retry, settle or close. Answers `ok` (access again), `real` (not backed here, or only a page its owner closed: the caller's fault), `later`, `failed`. |
| `pinFrames(first, count)`, `releaseFrames(first, count)` | `pin` and `release` by number of frame. An address past 2^30 is no small integer to V8, and a call handed one makes a number on the heap. |
| `pin(from, length)`, `release(from, length)` | A pin reads a frame back first where it is out, so a pinned frame is always resident; it is never trimmed, evicted or unmapped until released. A frame holds 4 194 303 pins at most (`MOST_PINS`, what its state word holds above its state): a pin of a range with a frame pinned that often pins none of it and answers `failed`, counted (`pinsRefused`). Short of room a frame brought back may have another of the range go: after twice as many looks as the range has frames they are held one after another (`pinsApart`), all let go of where one cannot be had. A range of which a frame answers `later` is looked at to its end first: it answers `failed` where another frame failed, else `later`, none pinned. Any thread releases a pin any other took (a buffer lent to a GPU worker). A release of a frame with no pin is refused and counted (`badReleases`); pins never released show (`pinned`, `pinsNow`). |
| `tell(to)` | Writes at byte `to` of the memory, a multiple of 4, `TOLD_BYTES` bytes that say where the space's words lie and whose opening this is, for a module of Rust on this thread that links Cellar's crate (`rust/src/space.rs`): `Space::at(to / 4).hold(address, length)` pins the frames that lie in a row on their pages from `address` on and answers where and how many bytes, `release` lets go of them, as `pin` and `release` do. `touch(address)` says a frame the clock trimmed used, as `fault` does, so an access goes on with no call out; any other frame is refused. A first frame on the disk, trimmed, or never backed is refused, nothing changed: `pin` it here, hold it there, and let go of the pin. How to hold bytes from Rust: [the crate](../rust/README.md). |
| `pinByCrate(to)` | `tell(to)`, and `pin` and `release` of this opening are then made by Cellar's crate where the frames are on their pages and were used since the clock's last look, as nearly always: a pin of one frame and its release 195 ns where they were 402, of four 310 where 993 (Node 24). Every other pin is made as before. The place is this opening's while it lives. |
| `releaseAll()` | Every pin on the space let go of, whichever opening took it and at whatever epoch, for a host that holds them all: at its process's exit, before `close({ end })`, or once every thread that pinned is gone. A pin names no holder, so it is the whole space's pins or none (see [A thread that ends](#a-thread-that-ends)). A pinned frame always holds a page, so it walks the RAM's pages, not the space's frames, and stops at the last pinned one (a 64 GiB space of 16 hot pages: about 0.02 ms, where a release frame by frame over the space took about 80 ms); a frame a detach moved pins to lets go of its page as at its last release. How many pins it let go of. |
| `view(from, length)` | Pins the frames of the range (reading back those out) and answers its bytes where they lie: an array of pieces, `Uint8Array`s over the memory - one where the frames follow one another in it, else one a run - never a copy; or the answer that is not `ok` (`later`, `failed`, `real`). A host API that takes a typed array (`VideoFrame.copyTo`, `GPUQueue.writeTexture`) takes a piece, `pieces[0]`, never the answer itself. With `debug` each piece is a `Proxy` (the array is plain), which those APIs refuse. Valid until `release(from, length)`. |
| `where(address)`, `runEnd(address, end)` | For a range pinned: where an address lies in the memory, and where the run of pages that follow one another from it ends, read without the lock and making nothing - a pinned range read piece by piece in place (a [lending](lending.md)'s borrower). Of a frame not pinned the answer means nothing. |
| `epoch()`, `detach(from, length, to)` | A range renamed under its pins ([Detach](#detach)): each pinned frame's page and pins go to the frame at the same place of `to`, a range of frames not mapped; the frame itself stays mapped with its contents gone, its next access backing it with a zeroed page. `where`, `runEnd` and `release` take the epoch a pin was taken at (`epoch()`, read after the pin) and answer and let go of where it went. `ok`, or `failed` with nothing changed and counted (`detachRefused`). |
| `pageIn(from, length)` | The owner's word that a range will be needed: frames out are read back now (in one run where they can be), not pinned. |
| `evictNow(from, length)` | The owner's word that a range will not be needed soon: its resident frames not pinned go out now. |
| `discard(from, length)` | The owner's word that a range's contents may go now: `evictNow` with nothing written. Each frame not pinned lets go of its page (given back once quiet) and of its copy in the page file; a write of it going on is stale and drops what it wrote, a read going on is stale. The frames stay mapped with no page: the next access backs each with a zeroed page through `map`'s own way, or a source's frame with its source's bytes - its program's writes to it gone too. A pinned frame is kept (`discardPinned`). Answers how many went (`discarded`). |
| `offer(from, length)`, `reclaim(from, length)` | An offer makes a range's frames the first room is made from, their contents let go of with nothing written (as a body that can be made again leaves the cache). `reclaim` takes them out of the offer and answers false where a frame's contents went meanwhile (`reclaimedLost`): it reads zeros. An access to an offered frame before `reclaim` is the owner's error: it reads the contents or zeros. `reclaim` answers for offers only: a frame `discard`ed and never offered reclaims true and reads zeros - a discard has no undo. A source's clean frame offered and taken loses nothing - its source makes it again - and reclaims true; one its program wrote reclaims false and reads its source's bytes. `offeredNow` counts the frames offered, `takeableNow` those room can be made from first now (resident, not pinned, offered and not lost): making room looks for no more than that many, so an offer taken and never reclaimed costs it nothing. |
| `trim(limit)` | A pass: the next `limit` pages of the RAM from the clock's hand looked at (the RAM's at most, whatever the space), each resident frame not pinned among them marked `FRAME_TRIMMED`. The next access to one faults softly and says it is used. |
| `markUse()`, `usedSince(frame, mark)`, `count` | For an instrument: which of the space's `count` frames a program uses in a time. `markUse` marks every frame on its page as `trim` does and answers the mark, 0 where the program reads no table (a window); `usedSince` then says of a frame `'unused'`, `'used'` (or come since), `'out'`, `'pinned'` or `'none'`. Each marked frame's next access is a `fault`. |
| `evictCold(limit)` | Up to `limit` frames trimmed at an earlier pass and not used since go out, oldest first; the RAM's pages looked at once. |
| `settle()` | Does the work that waited for quiet and may be done now, whichever thread asked for it: pages given back, frames written out where this thread has a page file, and bodies of the cache left where it was given the cache. Answers how much of every thread's still waits, the bodies' leaves among it. |
| `uncharged()` | One number of `figures()` alone, `uncharged`: the frames backed that the commit charge does not count, a source's still clean. One word read and nothing made, for a host that asks before and after it maps or unmaps a range. |
| `figures()` | Read from counters in the memory, the same on every thread, with no scan: frames backed (`backed`, including `shared` aliases), the state pages (`statePages`), frames resident, evicting, writing, on the disk, being read back, pinned; the counts of maps, frees, pins, trims, touches, evictions, pages out and in, cancels, stale work, failures, and `looked`, the pages the clock and `evictCold` looked at; of sources, `sourced` (frames given one), `filled` (fills), `fillFailed`, `fillLater` (fills whose bytes were not there yet) and `owned`; of frames on bodies of the cache ([Frames on bodies of the cache](#frames-on-bodies-of-the-cache)), `lentNow` (mapped onto a body now), `lent` (lends made), `lentEvicted` (lent mappings removed by eviction or the clock), `lendNoRoom` (cold raises refused for lack of room), `copiedOnWrite` (lent frames made their program's own) and `leaving` (pages whose body's hold waits for quiet); `uncharged`, the frames backed that the commit charge leaves out ([Commit](#commit)). |

`later` says room is on its way and this thread can finish it, or a source's bytes are (its `fill` answered `'later'`, [Sources](#sources)): an eviction waits until no thread holds an old delta, a page waits to be given back, or a frame is being written or read by a thread at work. A thread inside its own section holds its own evictions back too (its slot is among those the quiet waits for), so it leaves the section, `settle`s and asks again. A thread without a page file is not told `later` for a frame waiting to be written out, which only a thread with one can do. A `later` that does not end is a thread that ended and was not said gone (below): `figures().heldBy` names the one inside a section, `writing`, `restoring` and `lockedBy` what an opening held. `failed` says it cannot be done: no page free and nothing that can be evicted (every frame pinned), every frame this call put out refused by the page file with no other space's frames to give (a keeper with no disk or a full one: `putOutRefused`, never `later` for a room that cannot come), no frame of any space that can go (every one pinned or busy: `refused`) or only frames that must be written and no page file on this thread (`noPageFile`) - said at once, never a wait for a space that may sleep - the page file refused a read, or a frame another thread had busy did not come back in 30 s. Each is counted.

Contents that go - discarded, or offered and taken - read as zeros afterwards, a source's frame as its source's bytes: Cellar's contract, where a system that leaves them undefined allows any.

## Shared anonymous frames

A host can call `space.share(from, length)` on an
anonymous resident range of whole 64 KiB frames. Keep the binding it returns. A
second space in the same memory and page account binds a **fresh** equally sized
destination with `other.share(to, length, binding)`. That replaces the destination's
contents. Its old pages return after quiet. Unsupported ranges return null unchanged.
The host must keep both ranges exclusively reserved during setup.

A write through either frame table reaches the same bytes immediately. Per-space
commit charges stay in place. The physical pages belong to the group, outside the
eviction clock, until its last reader leaves. A binding cannot be pinned for a
private loan, discarded or unmapped. `figures().shared` counts these frames.

The sole surviving binding can call `takeBack()` to return its pages to normal
eviction in place. This succeeds only once the other readers have left and the
space has room. On success the binding is finished, the range is still mapped.

When a binding must become private, pause writers and call `binding.makePrivate()`.
The whole range is copied directly between pages once. A false result leaves a
live binding unchanged if there is not enough room. After success call `release()`
to drain any remaining tickets. The private destination then follows normal
eviction and unmapping rules.

For several ranges, pause writers and call `first.makePrivateTogether(bindings)`.
Include the first binding in the list. Use live bindings from the same opening
in strictly increasing address order. Gaps are allowed. The call reserves all
pages before changing any mapping. If it returns false, all live bindings keep
their previous mappings. After success drain each binding with `release()`.

Call each binding's `release()` before unmapping its range or ending its space.
The range becomes zero-on-access. A false result means the range is already
detached but an old reader can still have a delta. Retry `release()` after quiet,
keeping the account and quiet records live until it succeeds. Release is idempotent.

Binding handles are local to the thread that made them. On another thread,
open the original space and call `space.sharedAt(from, length)` for the
complete group. Pass the resulting source to `other.share(to, length, source)`
while that opening is live. It gives no right to close the original binding.
A stale source or part of a group is refused. The owner and generation are
checked again when publishing the new view.

Frame and page words hold the binding owner, references and quiet tickets.
A journal in the head lets another opening undo a partial share. Report a
stopped owner through the identity table. Repair unmaps only its views and
counts their frames in `figures().aliasesLost`. No zero mapping is installed.
Other views keep the same physical bytes. A sole survivor returns to normal
eviction once readers have left and its ceiling allows. If a reader or the
space's ceiling delays the return, the survivor keeps the pending work on
its first page. Call the survivor's `settle()` after quiet or after making
room. The range keeps its physical addresses throughout. A new live view
cancels the pending return. With no remaining view the page returns after
quiet. Call `settle()` on the retiring space to drain old readers' tickets.
Called by a thread inside its own section with frames waiting for quiet, `close({ end: true })` throws,
the end under way: leave the section and close again.
On a thread that may not block it returns false there, as for any reader waited for.
If `close({ end: true })` returned false before the end started, repeat the
close after quiet.

The pending count from `settle()` includes retired pages waiting for quiet
and groups waiting to return to the clock. On a nonblocking thread, if
a live holder prevents this opening from rolling back an unfinished read,
`settle()` counts the rollback once and returns without waiting. Call it
again after the holder releases the lock. It walks the same sparse wait
bits used by ordinary page returns. For binding work it tries the account
guard and the survivor's frame lock once each. If either is busy the work
stays pending. Report a stopped thread through the identity table so its
locks and journal can be recovered.

A host may call `settle()` between execution slices. A guarded walk that
finds only pending restorations records that fact in the sign of the
existing pending count. While `most` is full, subsequent calls on any
opening skip the binding guard and the walk across spaces. Ordinary
page returns and demand handling still run. A new ticket invalidates
the hint before publication. A new view cancels the source's retry.
When capacity opens the next call tries the waiting groups again. A
group needs room for its entire range, so partial room can still cause
repeated checks. Restoration itself never evicts other frames to fit.

### Ordering changes to bindings

The account reserves one lock word for binding changes across spaces. Acquire
it before a space's frame lock. Claiming a page, checking other spaces' tickets
and returning the page are one operation under the account guard. Repair uses
the same guard for recounting. An observer reads an already published sibling
head without taking its frame lock. Repair drops the current frame lock before
taking the next space's lock. Ordinary frame reads and writes take no binding
lock. Never call a binding operation inside `space.locked`.

If a thread stops during `takeBack()`, a third opening can acquire the
account guard before the source space recovers its journal. The page
account already identifies claimed frames. Both `sharedAt` and `share`
reject such a source, even with a handle acquired before the stop.
The source rechecks a pending release after taking its frame lock, as
taking it may itself have completed the interrupted conversion.

The page account tags the space count with a layout version. Use
`pagesAccountBytes` to size it and use the same build on all threads.
Two words per account (eight bytes total) journal one binding operation
at a time. During a return, a temporary page word protects the page
while tickets are removed. A new guard holder checks that word before
resuming the return, even if the address has been reused.

When publishing a wait, the journal names the target space, page and
kind of work before the bit, count and ticket or retry mark are stored.
A new guard holder finishes the publication even when repairing a
different space. It recounts the sparse waits so a second interruption
cannot double-count the first one.

During `takeBack()` each page moves directly from a shared placement
to a frame of the surviving space. The space's existing journal covers
the whole range. Recovery rolls back incomplete claims before commit
and finishes publishing all resident frames after commit. No guest
bytes move in either direction.

## Detach

A program that writes a buffer again while a reader still reads its old bytes in place (a graphics worker copying the last draw's vertices out) cannot write the same page: one byte holds one content. Windows answers a lock with discard by giving the buffer other memory; `detach(from, length, to)` is the frames' side of that. Each frame of the range a pin holds moves, page and pins, to the frame at the same place of `to` (whole frames, not mapped; the two ranges apart); the frame itself is left mapped with its contents gone, as `discard` leaves it, so the program's next access backs it with a fresh zeroed page and writes there. A frame not pinned is left as it is - nothing reads it in place. All or none: `failed`, nothing changed, where a frame of `to` is mapped, the frames moved and not yet let go of would pass `DETACHED_MOST` (256), or the account will not charge the frames moved to.

A pin's holder reads on where its pin went: it reads `epoch()` right after its pin, and passes that epoch to `where`, `runEnd` (a frame at a time once something moved) and `release`. A frame's pins taken at an epoch lie in the frame the first detach after it moved them to, else in the frame itself - and where that frame was detached in turn, in the frame the first detach after that one moved them to, and on, however many hops (a read follows them, at most as many as entries in use, so a table written meanwhile never holds it for ever); the release of the last pin of the frame a chain ends at frees every entry of it, and a frame a hop passed stays as its own detach left it, mapped with its contents gone; the space keeps a table of what moved (an entry a frame moved: the frame, the epoch, the frame it went to), read with no lock, its slots found by the frame's number hashed (twice as many slots as entries; a slot freed keeps a look going until no entry is in use). A frame detached is marked in its page word (a bit above the page, kept by every write of the page, cleared with its last entry), so a read with an epoch looks further only for a frame marked: it reads the word once, and where the mark is set reads the epoch after it, then the table - a detach that gave the frame another page by then marked it first and left the pin's entry (the pins hold it), so the look finds it. With nothing moved a read with an epoch costs what one with none did: `scripts/bench-workloads.mjs`'s `frames where, 0 moved` (a pinned byte's place read with the pin's epoch, 1 000 000 times, medians of 5), six runs alternating with the tree before detach: 15.3 to 16.6 ns (median 15.9) against 15.4 to 23.1 (median 15.9), Node 24, a shared VM. A read of a frame moved, with 16 and 256 moved out (a script of its own, as the gate weighs only like against like): 117.9 to 124.4 ns and 133.5 to 137.3 ns, medians of 5, three runs; a scan of the whole table took 2.7 us either way. A release with no epoch is of pins taken since the last detach. A frame moved to whose last pin goes is unmapped, its page given back once quiet and its charge with it, its entry freed. Meanwhile the moved page is held and charged as the frame it went to: the space holds one page more for each until its pins go.

Threads that pin a range and detach it order those calls among themselves (a pin's epoch is read after it). Another thread holding a delta from before - a translated region running on - may still write the old page until it is quiet, as after a discard. A thread stopped anywhere in a detach or in the release of a frame moved is repaired as any: an entry whose frame moved to holds no pins on its own page and was moved on by no detach since is freed (looked at again until none goes, so an entry whose hop led to one freed ends at its own frame), and a frame left zero with pins holds none. [`src/frames-detach.test.js`](../src/frames-detach.test.js) stops an opening after every change of each and checks the space whole.

## State pages

A space's frames' words - four a frame: its state, its generation, its page and the ticket or opening its busy work names - lie in pages of the account, one a chunk of 4096 frames. A chunk's page is taken as its first frame is mapped or given a source (zeroed: every frame of it FREE), recorded as the chunk's in its page word and then in the head's directory, then placed, and kept until the space ends (`close({ end: true })`), its frames unmapped or not. So an opening reads a chunk's place from the directory once and keeps it (a number a chunk, in its own heap): a touch, a fault's resident case, a view and a pin reach a frame's words with no directory read, and a map or a source takes the frames' lock for a chunk's page only the first time the chunk is used. The state is as large as the chunks ever used, not the space: one page for a process of a few frames, 256 pages (16 MiB) for a 64 GiB space fully used - 1/4096 of what the chunk's frames held at most. The clock, a room made and an eviction walk the account's pages and pass a state page (its page word says no frame); `figures().statePages` counts them. A thread that ends while it makes one leaves it named by its page word and not by the directory, and `gone` gives it back; one named by both is the chunk's. Where no page is free for a chunk's state, room is made for it as for a frame, and the map answers what that came to.

## Commit

The account keeps the commit charge, as a system with a page file does: each frame backed that may hold its program's own bytes - mapped, hot or on the disk, with a page or not - is charged once, when it is backed, and given back when it is unmapped or its space ends. A source's clean frame is not charged - not filled, filled or lent ([Frames on bodies of the cache](#frames-on-bodies-of-the-cache)) - as a system charges nothing for a file's clean pages: its source makes it again whenever it goes. It is charged when it comes to hold its program's bytes: at the fill of a frame its source says the program may write, and at `own`; a charge past the limit there is refused as a map's is - the fill fails (`fillFailed`), `own` makes none of the range its own and answers 0, each counted (`overCommit`). A frame whose writes are let go of (`discard` of a writable frame not made its own) is clean again, its charge given back. `figures().uncharged` counts the frames backed and not charged. `discard` and `offer` keep it: the frame stays backed, only its contents may go, as `MEM_RESET` keeps commit. The limit is the account's (`pages.setLimit(pages)`, the hot pages and the page file's room, which `createMemory` sets, [Memory](memory.md#commit)), less the pages the run holds for itself at that moment - places and reaches, the frames' state pages, the keeper's index and what it holds that cannot leave (a body that can is not counted: it goes for a frame) - and, where it counts a page file, less four, as a frame comes back into a full RAM only after another left. A map or a source that would take the charge past it backs nothing and answers `failed`, counted (`overCommit`), never a silent overrun. A map takes its pages first, then under one acquisition of the frames' lock backs the whole range - the charge and their state (`ZERO`: backed, no page) - and places the pages; pages it took for a range it could not back go back. A fault on one never charges again. Each space's charge lies in the account's head, one word, the one record of it; the account's charge is their sum, never a word of its own, and its limit (`H_COMMIT_LIMIT`) beside them. A commit adds to its space's word under the account's lock, the one lock that spans the spaces, after it summed the words: commits come one at a time, so the limit is never passed. A charge given back (an unmap, a frame that goes) is one compare-exchange on its space's word with no lock - lowering a charge never passes the limit, so it never waits and never meets a lock held, and an unmap is never stopped half done there; a commit summing meanwhile reads it high, never low. A space's end zeroes its word under the lock, so a give back that meets it finds the space ended and gives nothing; a space's `gone` makes its charge again from its frames' words, under the frames' lock its give backs are made under. `figures().backed` is the space's frames backed; the account's `figures()` has `committed` and `limit`.

A frame charged and given no page - mapped `deferred`, discarded, offered and taken, a source's not filled - gets its page at its first access the way a frame on the disk comes back: a free page, else room made (frames offered, then the clock's coldest put out to the page file), else the other spaces asked. The charge is what makes that room there: the frames backed are at most the limit, the hot pages and the page file's room, so while the frames' pages are all the RAM holds and the page file is theirs alone, a RAM full of frames has one not pinned to put out and the page file the room for it - the eviction waits for quiet at most (`later`, never `failed`). Where it cannot hold, a commit promises less than Windows': pages the run takes for itself after the frames were charged are refused to nobody, and come before a frame ([Room from the frames](memory.md#room-from-the-frames)); a page file of the host's own may share its room with something else, which the run's does not ([The run's page file](cache.md#the-runs-page-file)); a pinned frame is never put out; and a space's own ceiling (`most`) is its own. There a first access is refused as a fault for a frame on the disk is - `failed`, counted (`refused`, `ceilingRefused`, `evictFailed`), never a page given that is not zero.

## Sources

A file mapped as it lies - a program's image mapped as a system maps an executable, a media file a video editor reads - is a range of frames backed by a source: `frames.source(from, length, source)`. The frames count as mapped from then on, with no page; the first access to one faults, and `fault` fills it the way a frame on the disk is read back - a page taken ([Placement](#placement)), the frame busy (`restoring`) while the source fills it outside the lock, then mapped - the source being where its bytes are kept, as the page file is a paged-out frame's. A source is the host's:

```js
space.source(imageAt, imageBytes, {
    // All 64 KiB of the frame's page: the file at the frame's offset, zeros past its
    // end, the host's own changes to it made here. True where it could.
    fill: (frame, bytes)=>readImagePage(frame, bytes),
    writable: frame=>isWritableSection(frame),
});
```

- **Clean or its own.** A frame the program may not write (`writable` false) is clean, always: its contents are its source's, so whenever it leaves - the clock under pressure, `evictCold`, `evictNow` - it is let go of with nothing written (`lentEvicted` for a lent mapping, `discarded` for a filled page) and filled again on its next access. It is not taken before other frames: it ages as any, the clock giving it its second chance, as it may be the code a program runs most (an image's `.text`); only an offer puts it first. A frame the program may write is its own from its first fill: put out to the page file as any frame and read back from it, never filled from the source again. Nothing tracks writes: protection decides, as on a system with one. `writable` is asked at each fill; a program that makes a clean frame writable (`VirtualProtect` of its image's `.text`) has its host say so with `own(from, length)`, and the frame is its own from then on - resident, at once; not filled yet, or being filled, at its fill - as a write makes a page of an image a private copy. A write to a clean frame not made its own is the host's to forbid - it closes the frame's pages (`markFrameClosed`) or its code does not write there - and one that gets through is lost when the frame is next let go of.
- **Changes that span two frames.** The fill is the host's, any change to the file's bytes with it - a PE image's base relocations, 4 KiB blocks of fixups, several to a frame. Frames are filled apart, in any order, and each again after it went, so a fixup that spans two frames (four bytes at 0xFFFE) is written by each frame's fill for its own bytes of it, reading the value it changes from the file across the edge.
- **One source an opening.** A function does not cross threads, so every opening that may touch the range is given the source by its host, its own: the first `source` maps the range, a `source` of a range already backed gives that opening its source there. A frame touched on an opening given none fails its fill (`fillFailed`, the fault `failed`), as does a `fill` that answers false or throws; the frame stays unfilled.
- **A source replaced during a read.** A restore records each frame's generation before the first lookup and keeps it across retries to make room. It checks the generation before each source callback, before raising a cache body and under the lock before publishing a page. If the generation changes, the restore skips the remaining work for that frame. It answers `later` unless a step of the run failed. A failure to make room or read a frame takes precedence over any retry, including a change of generation. Retry with the current source installed on the opening.
- **Bytes on their way.** A `fill` whose bytes are not there yet - a block of a bundle still on its way, unpacked as it comes - answers `'later'`: the frame stays unfilled (made its own or not, as it was), its page is given back, and the call that met it (`fault`, `pin`, `view`, `pageIn`) answers `later`, counted as `fillLater`, not as a loss. The host knows when the bytes come: its thread leaves its section, waits for them on what its source waits on, and asks again. A range in which one frame failed and another is to come answers `failed`, whatever lies between them and whichever comes first. An opening forgets a range's source at its own `unmap` of it, or a later `source` over it; the host gives every opening a range's new source before any of them touches it again.
- **Unmap, discard, offer.** `unmap` takes the range from its source: mapped again, it is zeroed or backed anew. `discard` lets a frame go back to its source: the next access fills it again, a frame the program wrote included. An offer of a clean frame loses nothing when it is taken (`reclaim` true); one the program wrote loses its writes (`reclaim` false) and reads its source's bytes.
- **In the state word.** Whether a frame has a source, whether it is clean and whether its program made it its own are three bits of its state word (no word more a frame), so every opening sees them - a host asks `sourceOf(address)` and makes its writes' ranges its own (`own`, which takes no lock where nothing is to change) rather than keep a map of the ranges and their clean frames beside them - and a thread that ends while it fills a frame leaves it unfilled again (`gone`), its own as it was.

## Frames on bodies of the cache

A file already in the run's cache - its bytes the bodies of a keeper whose segments are pages of the same account (`pageArena`) - is mapped as a system maps its page cache into a process: a frame is the body's page, not a page of its own filled with a copy. The source names where a frame's bytes lie, `body(frame)`: the body's name and the offset of the frame's first byte in it, null where they do not lie as they are (an image whose sections are laid out apart from the file, relocated). The opening is given the cache - a `Reader` - as `openFrames({ ..., cache })`:

```js
const space = openFrames({ memory, table, at, nullFrame, pages, quiet, pageFile, cache: reader });
space.source(viewAt, viewBytes, {
    fill: (frame, bytes)=>copyOfFrame(frame, bytes),    // where it cannot be lent
    writable: ()=>false,
    body: frame=>({ name: `files/${fileId}`, offset: (frame - first) * 65536 + viewOffset }),
});
```

- **Lent at its first access.** A frame clean, not made its own and not writable is lent where the body holds all 64 KiB of it at a page of the account: its first access holds the body (the reader enters the body's record under the frames lock, so the keeper neither cools nor moves it), points the frame's entry at the body's page and maps it (`LENT`), with no page taken, nothing copied and nothing charged. A body cold is brought back first, the lend blocking as `keep` does: only the body the frame lies in, so a file kept as blocks (a bundle's) is read a block at a time, and a frame never touched reads nothing. Where the body does not hold the frame whole at a page - the tail of a file shorter than its last frame, a body placed at no page's start, a keeper whose memory is not the account's, a reader of another memory object than the frames' (a place in another memory means nothing here), or of another index than the one the space first lent through (`reader.shared`, recorded in the space's head: an opening given such a reader is as one given none - it lends nothing and lets go of no other's holds) - or the cache returns no body or throws `NoRoom` on a cold raise, the frame is filled from the source as before. Other lookup errors and exceptions from the source propagate to the caller. A body of 64 KiB or more starts on a page in a keeper on `pageArena` (its block a power of two from a segment's start, a segment from a page), so a frame is lent where the file's offset at it is a multiple of 64 KiB in its body.
- **One copy.** Every frame of every space that maps the same bytes points at the same page. A space holds a body's record once for all its frames on the page (`P_LENT`), and each space its own: the keeper keeps the body while any space holds it, whatever the pressure, as it keeps a body read.
- **Read only, or a copy of its own.** A lent frame is clean: its program may not write it, which the host's protection says, as for any clean frame (`markFrameClosed` or its code). A write to a copy-on-write view is the program's copy: the host calls `own` on the frame, which lets go of the lend - the frame mapped no more, charged now - and the next access fills a page of its own from the source, that one frame copied; the body is never written. A lent frame pinned is not made its own until it is released (`own` answers fewer). A view writable to the file itself (`MAP_SHARED` of a file a program writes) is not a lent frame: it would be a body a writer reserves and commits anew, the frames of every view remapped to it.
- **Let go of once quiet.** `unmap`, `discard`, `evictNow`, `own` and the space's end let a lent frame go; the body's record is left once the space's last frame on the page went and no thread holds a delta that led to it - the same wait as a page given back, though no page is given back by it, so a room made does not count on it (`figures().leaving`, not `giving`) - so a thread still reading through an old delta reads the body, never another's bytes. Each page stores its own quiet ticket in place of its frame count. A reader entering later cannot delay that leave, even across repeated repairs. `releaseAll` lets go of the pins on lent frames too.
- **On the clock.** A lent frame lies on a page no frame of the space owns, so the clock's walk of the RAM's pages never meets it: the clock walks the frames as well, as many as the pages it looks at and one pass of them at most, from a hand of its own, and only while a frame is lent. A lent frame not pinned is trimmed, and let go of where it was trimmed at a look before and not used since - nothing written or copied, its body's hold let go of once quiet - so a file mapped and forgotten leaves the cache free to cool it; its next access lends it again. An opening with a live reader of the recorded cache can finish pending leaves and end the space. A closed reader leaves them waiting.
- **Interrupted holds.** Before lookup, the space checks that the cache uses the same memory and matches any committed index root. The reader looks up the body and raises it outside the frames lock. The space checks compatibility again under the lock because a concurrent first lend can commit a root during lookup. Under the lock, the space records the transfer and claims one of 64 words in the cache root by record number. Contention falls back to a fill for a lend and leaves a release pending for another settle. Even on a blocking thread, `close({ end: true })` returns `false` with the end under way if another space holds the transfer word. Retry after that transfer finishes or its space repairs it. Before starting the end, close takes the frames lock and repairs a stopped holder. If that leaves a body mapped or a release pending, close requires a matching reader and throws without starting the end when none is available. If the reader becomes unavailable while releases are pending during the end, close returns `false`. Retry on an opening with a matching reader. The reader marks the count as it enters, or marks an existing hold before leaving. The page's lend word commits the change. Until the first such store the index root is provisional (negative high word), available to repair even without a reader. A refused transfer leaves the next lend free to choose its index. A repair checks that word and the mark, so it can clear the mark and return any extra reader in one atomic step, even if another repair stopped. Repair repeats the keeper notification if the last reader already left a retired record. Pending pages keep their tickets through repair. Only a newly orphaned page joins the leave queue. A cache with only `lend` and `unlend` cannot recover a hold interrupted between those calls. Such openings use `fill` and leave pending releases to an opening with a matching reader.
- **Reads in progress.** The account keeps each page on the reader's identity until the frames lock protects publication. Before mapping a body, publishing a fill or releasing a claim, the reader checks the frame's state, generation and reader ticket under the lock. A replacement can stop after releasing the old claim but before advancing the generation. The ticket protects a new reader even then. If a wait hook throws, the reader only rolls back unfinished reads and calls no more source callbacks. A failed or stale fill returns a private take. Publication checks `most` again under the lock before charging the frame. If another opening used the last slot during the read, the reader returns the page, keeps the source or disk copy and answers `later`. If publication meets a live lock holder, a nonblocking reader can answer `later` immediately. A failed read of a current frame still returns `failed` and counts once, even if rollback must wait. A worker adds up only time spent waiting for the frames lock to publish or roll back, including sleep and service turns inside the wait. Reads, fills and work to make room do not count. All publications and retries of a restore share this total, as do all restore runs in one `pin`, even across resident frames. If the lock is still busy after a wait brings the total to at least `GONE_BOUND_MS`, the worker throws `LockHeld` with the accumulated wait time. Retry on the same opening. It keeps the unpublished pages private and rolls back the unfinished reads under the lock before retrying, settling or closing. A stopped reader leaves those takes to `gone`. A frame returning a published page takes it back from its exact space, clears the frame or quiet ticket and only then makes the page available again.
- **Waiting to finish a read.** Once a frame is marked restoring, its reader must publish or roll back under the frames lock. The reader checks its fence on each attempt and serves the thread's wait hooks. Where blocking is allowed, it sleeps in slices bounded by the remaining time. A stopped holder that still appears live can delay subsequent retries until the host fences it. A stopped reader is repaired by `gone`. No queue limits the number of frames in a read.
- **What it costs.** A transfer uses two words per space and 256 bytes per cache. The page records take 16 bytes each. The complete head takes 1 072 964 bytes for 65 536 frames over 4 GiB of RAM.

## Use without an accessed bit

Wasm has no accessed bit, so the frames learn use as a system without one does: a clock's hand goes round the RAM's pages, each saying which frame it holds, and sets `FRAME_CHECK` on the frames it passes (`FRAME_TRIMMED`); the first access to one takes the slow path, whose `fault` clears it. A frame the hand finds still trimmed was not used since. `trim` moves the hand without evicting; `evictCold` takes the frames trimmed at an earlier pass, oldest first; and when a page is needed and none is free, the hand goes round at most twice - the first lap trims what the second evicts - and, where every frame was used again meanwhile, a third lap takes any resident frame not pinned. The hand and the pass are counts in the head, and a long run passes 2^31 and 2^32 with them: a page is the hand's count taken as unsigned, modulo the RAM, so every look is at a page of the RAM, and passes are compared by their difference as an int32, so a frame trimmed before the wrap is older than one trimmed after. What the frames do scales with the RAM, never the space: the hand, trims, evictions and the work waiting for quiet walk the pages, the states are counted as they change, and the lock is held for one frame at a time, never over a walk.

## Quiet

Generated code keeps a frame's delta in a local for as long as a region runs, and writes through it. So an eviction unmaps the frame at once - every reader from then on takes the slow path - and writes its bytes out only once every thread that was inside a section has left it: a region running on writes the page nobody has been given yet, and the write goes out with it. `openQuiet({ memory, at, slots, identity })` keeps an era and one word a thread in the memory (`quietBytes({ slots })`): a thread's slot is its identity's place less one; it `join`s, `enter`s before it reads deltas it may keep (its word says the era it entered at) and `leave`s when it holds none, `part`s when it ends - or, for a thread said gone ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)), it is fenced, waited for while inside its section a bounded time, and parted. Whoever changes a mapping takes a `ticket()` after the change is stored, which moves the era on, and keeps it in the memory beside what waits on it - a page to give back, a frame to write out. `passed(ticket)` is true once every thread inside a section entered at the ticket's era or later; any thread asks it, so the first thread that settles after the quiet does the work, not only the one that asked, which may have ended. An access to a frame whose eviction still waits takes it back (`cancelled`) - its page is still its own. A generation per frame makes an eviction or a restore that outlived a free, a remap or a cancel do nothing (`stale`), its page given back. Opened with `joins: false`, an opening only takes tickets and asks whether they passed: it has no slot (its thread's place may be past the slots) and its close parts none - what an opening of a space by its place opens, beside any opening of the same words its thread may be inside a section with.

A thread blocked in `fault` while another reads the frame back still serves what it serves ([Bell](bell.md#serving-while-waiting)): the keeper's thread waiting on a worker that faults is the case it is for. The keeper's own thread touches frames only through `pin` or `view`.

## A thread that ends

A worker terminated in the middle of its work cannot say what it held, so whoever owns it says it for it, from its `exit` event, as `Keeper.writerGone` is said for a writer. The host keeps each worker's quiet slot and its opening's `frames.id` (its pages' opening's id, `Pages.id`), and when it ends calls:

- `quiet.part(slot)` - a thread that ended inside its section held back every ticket taken since it entered: no page was given back and no frame written out, and making room answered `later` for ever. Parted, the tickets pass and the next `settle` of any thread does the work. Until then the figures name it: `figures().heldBy` lists the slots that hold back the oldest work waiting, and by how many eras.
- `frames.close({ end })` - this opening ends; with `end`, the space ends with it (the host has closed or said gone every other opening): every frame let go of with nothing written, its page given back and its copy in the page file dropped, the gives that wait for quiet waited out while the thread serves, and last the state pages given back; the pages under the head and the table are the host's, which took and placed them, and it gives them back once the space ended (nothing could record a give of the pages its own record lies in). The end is done only once no other thread looks at the space from before it - one that puts out any space's frames for room, or mends after a thread gone, takes this one's lock by its place alone - so nothing is written there after `close` answered true. A thread that may block waits for those, 1 s at most; `false` then, as where it may not block, asks for another call. Every step of the end is done again by whoever finds it not done - the want taken by an exchange, the account's word set free, each state page taken again (`pages.retake(page)`, a page placed with no mark) before its page word is cleared and it is given - so an opening stopped anywhere in it leaves the end to the next settle or close, and its repair puts back what it held. A mapped body or pending leave requires an opening with a matching cache reader, including after repair. Close also refuses where a frame is pinned (`figures().pinsNow`): a pinned frame keeps its page, which the end would leave taken for good with nobody to release it, so the close throws before it changes anything, and the host releases the pins (`releaseAll` where it holds them all) and closes again. Once its frames are let go of, the end is recorded in the space's head (under way), so the settle that finds the gives done finishes it, on any opening - this close at once where none waits. If a nonblocking thread still needs quiet or a cache release is blocked by a busy transfer or an unavailable reader, close returns `false`: the end is under way (`figures().ending`), a call that would back or move a frame is refused meanwhile, and the next settle or close - this opening's or another's, on any thread - ends the space. It answers `true` where it closed, and ended with `end`. A shared-page reader can also cause `false` before the end starts. If `figures().ending` is false, retry `close({ end: true })` after quiet. A settle alone cannot start that close.
- **Nowhere to put a frame out.** Where the page file refused a frame and took none since (no disk, a full
  one), or there is none, what must be written is not looked at: the clock goes over the frames with nothing to
  write alone, found by a bit a page and a bit a word of those, so a miss costs by what can leave and not by
  what lies there. A second after a refusal, and wherever nothing else can go, one written frame is offered: a
  disk with room again is found by it, and the clock goes over all once more.
- **Several spaces on one account.** Each process's space takes its pages from the run's one account. A space short of pages whose own clock found nothing to put out, or that has 16 frames or fewer where the others hold more than it, puts out another space's cold frames itself (the run's clock, [Memory](memory.md#the-runs-clock)): any space is opened by its place alone (`openFrames({ pages, space, pageFile })`, its parts read from what its head records - every opening of a space gives the same table, null frame, base, quiet and prefix, of `PREFIX_MOST` (64) UTF-16 units at most, or is refused), its frames looked at and put out under its own lock by its own look, written out through the asking thread's page file once quiet, counted `othersPutOut` on the asker and as the space's own put-outs; a space whose threads all sleep gives so. Beside it, so that none is starved, the account keeps a demand and a word a space - as many as it was made for (`openPages({ spaces })`, 64 by default), one more refused loudly. A space whose room is not found, nothing of its own or of any other space put out now, while put-outs are on their way (its own of others' frames waiting for quiet, another thread's) or the keeper said it may give (`pages.spare()`, [Memory](memory.md#the-keeper-a-giver-to-the-same-want)), adds what it needs to the demand and answers `later` (else `failed` at once); `frames.waitRoom(timeoutMs)` waits for it on a bell, not a spin, serving meanwhile, and answers whether pages were given: then the call is made again; none given in the time, the space's want is taken off the demand (`wantsWithdrawn`), so a host that gives up leaves no other space putting frames out for it (`CannotWait` on a thread that may not block, which asks again later). Every space's slow path - a fault, a room made, a settle - reads the demand first (one load), and where it is not 0 and the space's frames hold more than its share (the account's pages over the spaces open), evicts its own coldest through its clock, past what is on its way already, and takes the pages off the demand as they are given. A space at or under its share never gives for it - but for the takers' part of the demand, what a place or a reach that is no space waits for ([Memory](memory.md#room-from-the-frames)): for that it gives its coldest past any share, as the run's own memory comes before a frame. The demand is met at a space's own next call, by the run's clock of a thread that wants room, or by the keeper's sweep. `openFrames({ most })` is the host's ceiling for a process it keeps small: its frames hold that many pages at most, its own evicted past it. The demand is for the account's lack only: a space its own ceiling stops, with none of its own to evict, answers `failed` (`ceilingRefused`) and asks nothing of others, who never pay for a cap its host chose. A space's word counts the pages its frames hold, moved by the space alone and made again from its words by its repair. The first open of a space makes its head, under a lock of its own (its maker's id, `lockOwned`): the account's word taken as the maker's (its id, negated), recorded in the head, made the space's, and the head's count said last - so a maker refused (every word taken) or stopped anywhere leaves the head unmade, and the next open finishes it: a word recorded is made the space's, one taken and not recorded is freed by the repair of a maker gone; an open that finds a live maker inside waits `GONE_BOUND_MS` at most, then `LockHeld`. An account's space word is freed by that space's end (`close({ end: true })`), and by nothing else: its want is taken off the demand and its word freed then. A space is named by its word's place and the epoch the word had as it joined (a space's joining moves it on, under the account's lock, before the word is taken): every call naming a space - an end, a commit, a charge given back, a hold, a repair - checks it, so an end resumed after the space that joined the word next (by the next settle or close of an end stopped part way, or a second close with `end`) does nothing, and never ends, uncharges or holds another space. So a host ends what was made in the account when the threads that made it are gone - a space made whole, and a head half made alike: it opens the space and closes it with `end`. On a head half made that open frees a word taken and not recorded, takes its own and makes the head whole, and the end frees that word. The account does not free the word at the maker's `gone`, as it does not know whether the head recorded it, and freeing a word the head recorded could put two spaces on one word. A run asked of the spaces (pages one after another, which pages given apart do not make) is read beside the demand: the first space to look chooses where, of pages free and any space's frames (a frame's page is placed as its space's, `framedBy(place)`), every space that holds a page looks at the choice, each puts its own frames there out once all found nothing of theirs in the way, and the run's pages are kept for its asker; a space with a pinned frame there raises the run's floor past it, and one that can make no run refuses, saying why ([A run of pages](memory.md#a-run-of-pages)). `figures()` has `cameStraightBack`, the frames a thread put out and read back within a second, and `cameBackMost`, the most of them in one second of any thread: many say the space has not the pages its steps need. It has `held`, `wanted`, `most` and the counts `gaveForDemand`, `gaveForRun`, `wantedOfOthers`, `othersPutOut`, `noPageFile`, `ceilingRefused`; the account's `figures()` the `demand`, the `spaces` open and the pages they hold (`held`). The touch costs nothing more: 0.48 to 0.74 us against 0.46 to 0.88 before, 6 runs in both orders (`scripts/bench-frames.mjs`). A space's head takes 16 bytes per account page and 4 per chunk, plus the waiting bitsets, counters and fixed records included by `framesBytes`; its frames' words a state page a chunk used.
- `frames.gone(id)` - what the opening held, wherever it stopped. Its id is the pages' opening's, which is the thread's identity ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)): every call that takes the frames' lock, and every fault, checks its fence first; `gone` fences it, waits a bounded time while it holds the lock, and repairs - and `identities.gone(id)` runs it before the account's repair: a thread ends between any two of its stores, so the frames are made whole from their own words. Each frame's state and the page each page records are the truth, and a page is always a frame's, on its way back (`P_GIVE`, a quiet ticket), or the account's - never none, never two. A frame whose page went is finished (an unmap or an eviction cut short); one whose page is still its own is mapped as its state says; a frame it was writing out is mapped again from its page, or on the disk where the write was done; one it was reading back is on the disk again (one it was filling from its source unfilled again), its page given back once quiet; and the table's seams and every count (the states, the pins, the pages on their way back) are made again from the words. The frames' lock, where it died holding it, is broken (`lockedBy` names the holder, `locksBroken` counts it). Then the account (`Pages.gone`): the grow lock it held, the pages it took that the frames do not record given back, and its hints and counts made again from its words. Its cost is O(frames of the chunks used + pages): it walks the words of every chunk with a state page and every page's under the frames' lock, so every frame operation of every thread waits for it; chunks no frame uses cost nothing. Every frame backed (`source` over the whole space, Node 22, a loaded 4-core VM, three gones each): 15 to 22 ms at 32 768 frames (2 GiB), 27 to 45 ms at 65 536 (4 GiB), 91 to 97 ms at 196 608 (12 GiB), 293 to 358 ms at 2^20 (64 GiB). It is as rare as a thread that ends. Until then a frame the opening was writing or reading stays `writing` or `restoring` in the figures, and a thread that waits on it is answered `failed` after 30 s (`waitTimedOut`), the frame left as it is.
- Its pins, which nothing names an owner of: a pin is lent to another thread and let go of by it (a buffer a GPU worker reads), so whose it is is the host's to know, as it keeps the loans its threads made. The host lets go of the dead thread's pins (`release`), or, where it held every pin the space has, of them all (`releaseAll`); `figures().pinsAtGone` shows the pins left when it was said gone, `pinsNow` those still held.

A thread that ends inside `gone` itself leaves what it was repairing to be repaired again: `gone` of that thread, then `gone` of the one it was saying gone (each is whole from the words, whatever was done of it before).

`figures().pages` says what the pages' account holds the same way: the grow lock's holder, the locks broken and pages given back for openings gone, and the pages taken and not placed now.

## Failures and what is not checked

A disk that refuses or throws while a frame is written out leaves the frame mapped again, its bytes whole (`evictFailed`); one that cannot read a frame back leaves it out (`restoreFailed`, `failed`). A thread without a page file evicts nothing and reads nothing back; a frame out freed there leaves its copy (`undropped`).

A page file on another thread is asked over a link, and the name and the view made for each call are garbage at every fault. `pageFile.byFrame`, optional, takes the same three calls by numbers instead, and is called in their place: `evict(prefix, frame, generation, offset, length)`, `restore(prefix, frame, generation, offset, length)` and `drop(prefix, frame, generation)`, `offset` the byte of the memory the page lies at. `prefix` is the space's own string, as one page file serves every space of its account. Where the disk needs a name, `frameName(prefix, frame, generation)` makes the one `evict` is given, so a frame put out by one form is read back by the other. A host gives the three calls by name as well: a Cellar before 2.1 calls only those.

A source's callbacks (`fill`, `body`, `writable`), a cache lookup they raise and a thread's wait hooks run in the middle of a read and must not change the mappings of the same space on that thread (`map`, `unmap`, `source`, `discard`, `evictNow`). That is not supported and not defended: such a change can leave the read answering `later` or reading the source it replaced. A `fault` or `pin` of a frame the read holds answers `later`. Changes from other threads are what generations and the reader ticket protect.

A view kept after its `release` reads whatever the page holds next: nothing in a plain `Uint8Array` can say it was released. `openFrames({ debug: true })` hands out views revoked at their release, so a use after it throws: each view is one pin, and a `release(from, length)` made on the thread that took the views revokes the oldest view of that range still out (two views of one range, one release: the first is revoked, the second still reads), so a plain `pin` of the same range released first revokes the oldest view too, and a release made on another thread revokes none here; such a view is a `Proxy`, which host APIs that take a typed array (`VideoFrame.copyTo`, `GPUQueue.writeTexture`) refuse, so it is for JS-side checks. What is always checked: a release without a pin, an unmap of a pinned frame, and every pin still out, in `figures()`.

## Separate address spaces

Use `createSectionStore(run)` from the advanced entry for byte ranges that cannot
share hardware mappings. One coordinator owns the store. Its `index()` creates
a sparse index for a section or a writer. An index's `get(key)` lends a read-only
4 KiB page until the next change, or returns undefined for zeros; `size` and
`keys()` are its pages not zero. A writer's
`observe(key, section)` takes a reference. Publish its edits using
`section.merge(key, offset, bytes, writer)`. Omit the writer for exclusive writes.
Release observations with `delete(key)` or `clear()` when a mapping ends. Clear
the section when the last handle and view are gone. The last reference returns
each slot and empty 64 KiB ranges go back to the run.

Use `frames.takeResident(from, length, pages)` to take over complete anonymous
frames in the same opening. With a different account, a partial frame, a
nonresident, pinned or shared frame, or an outstanding reader, the method
returns null and leaves the whole range intact. On success each returned
page number is a take of `pages`. Give it back with `pages.give(page)` when
finished. The old frames stay backed and read as zeros on their next fault.
Unmap them to release their commit charge.

For the last complete view of a section, call
`store.capture(frames.takeResident, from, length, sectionOffset)` instead of
merging every guest page. A successful transfer returns an array of indices,
one per 64 KiB frame, with keys relative to the start of the section. Empty
frames go back at once. Empty slots are available to subsequent merges.
The store owns the transferred pages until the last reference is dropped.
A null result leaves the guest range intact for the ordinary merge path.

Pass a fourth argument to `takeResident` to receive the refusal reason after
the lock has been released. The opening must use the same Pages handle so
that the transferred pages stay with the same owner.

`store.figures()` returns the bytes stored and reserved (`storedBytes`,
`reservedBytes`), counts and byte totals for attempted and accepted ranges
(`tried`, `triedBytes`, `taken`, `takenBytes`), refusals by reason (`refused`),
elapsed scan time in milliseconds (`scanMs`) and two histograms. Bucket n counts frames with n occupied 4 KiB slots.
`byFill` counts newly captured frames, including empty ones.
`rangesByFill` counts live frames, including ranges placed by merges.
`returned` counts transferred frames given back. `heldMs` sums their
lifetimes to the last release, including reuse of their empty slots.
Immediately returned empty frames contribute zero time.
