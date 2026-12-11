# Cache - Keeper and Reader

[Home](../README.md) · [Remote keeper](remote.md) · [Channel](channel.md) · [Benchmarks](benchmarks.md)

One Keeper places named byte bodies in one memory, manages their memory budget, and optionally keeps cold bodies on disk. Each thread has a Reader. Hot reads need no call to the Keeper; reservation and promotion from disk do.

A body of up to a quarter of `segmentBytes` (a page at least) is placed in a shared segment, in the smallest free block of a power of two that holds it, and takes its length rounded up to a grain of 512 bytes: the end of the block it leaves is free again for other bodies, so small bodies lie several to a page and a page is whole again once the last of them goes. A body's offset in its segment is a multiple of the grain; `grainsOf(length)` is the room a body of that length takes. A larger one, held memory included, takes a segment of its own: a range of its length rounded to a page, counted in the budget at that size, and given back to the memory the moment the body goes (evicted, cooled, dropped, released or abandoned), not after `releaseAfterMs` as an empty shared segment is. Placing a large body over the budget lets go of empty shared segments, then makes room from the least recently used bodies as any reserve does.

Room is made only where the bodies leaving make it. A body is refused before anything moves for it when it is larger than the budget could ever hold (a shared body's page, a large one's pages), or when the budget would not hold it even with every body that can leave gone (held memory and bodies read or only copies stay, and a shared segment gives back budget only once every body in it goes). A range the memory refuses while the budget has the pages moves no body either: a body leaving gives back budget, not the memory's room (`figures().segmentFailures`). A shared body is placed in a block formed by every body in that block leaving, each able to, within the segment's reach or a growth the budget has room for; a body whose going forms no block, because the rest of its block is another body's, stays. `makeRoom`, the room a take of the account asks for, lets go of the room readers let go of and of empty segments first, asks the same before it cools anything, then makes all the room the take needs. A body written anew under its name goes, in this order, where there is room; over its old body's own block where no other body need go; where the least recently used bodies make room; over its old block with the bodies beside it gone, each able to: its old body is given back only once the new one is placed for sure, and a refusal leaves it as it was. A body of a segment of its own keeps that segment for a new body of as many pages; a larger one is placed afresh, the new range taken before the old one is given back; a smaller one, of any length, where no room is to be had elsewhere, takes a range of its own pages in place of the old one, given back whole, so a full budget still takes a body written anew smaller.

Held memory (`hold`) up to a quarter of a segment is placed apart from bodies, in shared segments of its own: it never leaves, so placed among bodies it would keep their whole segment from going when room is made. Apart, one 4 KiB scratch costs the budget 4 KiB, and every segment of bodies around it can go.

## One memory

Everything the Keeper holds lies in one `WebAssembly.Memory`: the index (its root, the chunks of records, the names, the table), every segment, the Keeper's piece for the disk and, where the Keeper makes its account itself, the account's words. `memory` gives it one: an arena, `createArena({ bytes, most })`, or a host's own `{ memory, take(bytes, align), give(offset, bytes) }`, its kernel deciding where ranges lie (a machine's RAM, whose pages the Keeper then holds bodies in and puts out to its disk); without one, the Keeper makes an arena of its own, as large as its budget and its index may grow to. `keeper.shared` is `{ memory, root }`, all a thread is handed: a segment taken later is a range of the same memory, read through it, so nothing more is ever handed over, and a Keeper given a memory makes no buffer of its own. A body's offset is absolute in the memory. The memory's buffer is of a fixed length, so a view of a body is one every host API declared without resizable buffers takes (`VideoFrame.copyTo`, `GPUQueue.writeTexture`, an OPFS handle; [Editor](editor.md)); a thread holding a view of the buffer before the memory grew makes it again once a range lies past it.

Every segment starts on a multiple of `segmentAlign` in the memory (4 KiB by default): a host that maps cached bodies into a program's pages (a view of a file mapped onto the Keeper's frame, no copy) names its frame, and every body of a frame or more then starts on one, as a body's block is a power of two from its segment's start. A shared segment is a range of `segmentBytes` taken with its first body, and a page of it counts in the budget only once something is placed there: the budget counts it to the page past the last block placed in it, and that count does not come back down while the segment is held; one emptied is let go after `releaseAfterMs`, or at once where a reserve or a take of the account (`makeRoom`) wants its room. Within the segments, room already counted is placed in first, so that none grows while another has room. A body goes to and from a disk that takes only views of fixed memory in one write where it can, else a piece at a time through the Keeper's own piece, as does a body moved from one pack to another: at most 1 MiB (`figures().ioScratchBytes`), however large the body, and a body is in a pack only once all of it is written. Beside the segments' memory, their room lists take 9 bytes a grain of each shared segment held (`figures().metadataBytes`; 288 KiB for one of 16 MiB): the Keeper's own memory, outside the budget and in the account as its `controlKind` ([Account](account.md)), as are the index's ranges.

## Page and worker

Here the Keeper runs on the page without a disk. For OPFS synchronous handles, run the Keeper in a worker. A Reader on another thread reaches the Keeper through the [remote keeper](remote.md).

```js
// page.js
import { answerKeeper, createChannel, openKeeper, serveKeeperChannel } from '@bottlify/cellar';

const keeper = await openKeeper({ budget: 256 << 20, disk: null });
setInterval(()=>keeper.sweep(), 1000);

const channel = createChannel();
serveKeeperChannel(channel, answerKeeper({ keeper }));

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.postMessage({ shared: keeper.shared, channel });
```

```js
// worker.js
import { createReader, openClient, openKeeperClient } from '@bottlify/cellar';

self.onmessage = ({ data })=>{
    const { keeper } = openKeeperClient(openClient(data.channel));
    const cache = createReader({ shared: data.shared, keeper });

    if (cache.put('blocks/42', Uint8Array.of(1, 2, 3)))
    {
        const sum = cache.with('blocks/42', body=>body.reduce((a, b)=>a + b, 0));
        console.log(sum); // 6
    }
};
```

The example omits application shutdown and error reporting. The Keeper must be available while a worker blocks for its answer.

## Reading

- `with(name, read, { wait })` calls `read` with an in-place view, or returns `undefined` on a miss. The body is pinned while `read` runs; where `read` returns a promise, until that promise settles, and `with` answers a promise of what it settled to (or of its rejection). Do not keep the view past that or mutate it.
- A read that returns a promise holds the body with no limit in time: a read that awaits (a check of a signature, a build) or an object that reads its body for its whole life. A limit would take a body from a reader that is only slow, so a hold never settled shows instead: `figures().holding` on the reader (the holds now), `oldestHoldMs` (how long the oldest has held its body, `null` where none does), `held` (every hold made), and `entered` on the Keeper. A name written anew while held leads to its new body; the held view still reads the old one, which goes once the hold settles.
- `with(name, read)` hands `read` a view of the body where it lies, valid only inside `read`. A hot body read again is read through the same view while it stays where it is, so a read makes no object of its own and a body read item by item (a glyph, a table entry) makes no garbage per read.
- `hold(name, length)` returns memory the reader writes and reads in place for as long as it holds it: a reservation the Keeper takes back only when its writer is gone (`abandonAfterMs` does not apply), never cools, moves or writes to disk, and no one reads through `with`. It counts under its name (`under`) and against the budget like a body. `abandon(name)` lets it go; its room is the Keeper's again before it next places anything - a `reserve` of any name, a raise, a take of the account (`makeRoom`) - or at a sweep that reaches its record, whichever comes first. Use it for working memory with an owner, such as a ring a realtime thread reads, not for values.
- `keep(name)` brings a cold body back and keeps it hot until `unkeep(name)`: for a body read many times in a row (a timeline's window), each read a `with` as before, which finds it where it lies. It blocks while the body comes back; `keepLater(name)` does not (it needs the Keeper calls' `raiseAsync`, which the remote keeper's have). The pin is a reader in the body's record in the shared index, so the Keeper neither cools nor moves it, and a pin never let go of shows: `figures().keeping` on the reader, `entered` on the Keeper. Each keep enters the record the name leads to then: a name written anew while kept is kept again, its retired body staying kept as well, and `unkeep(name)` lets go of one keep, the oldest first, so the retired body goes before the current one. False where the name has no body or it could not be brought back (`keepFailed`).
- `coolNow(name)` is the owner's word that a body will not be needed soon (`keeper.coolNow` on the Keeper's thread): it goes cold at once, not after `coldAfterMs` - to the disk, an only copy written first, or away where it can be made again and its disk policy says so. Refused, and counted (`coolNowRefused`), where it is read, written or kept now, held memory, or an only copy the disk cannot take; false and not counted for a name with no body; `cooledNow` counts those that went.
- A moving body is reported as cold by `look`; a normal `with` misses and asks for it back. With `wait: true`, a blocking promotion is attempted and the body is read once the move is over, if available.
- `waitFor(name, timeoutMs)` waits until a name has a body - hot, cold or moving - that a writer on any thread commits meanwhile: a block a source's `fill` answered `'later'` for, still loading into the cache. True where it has, false where the time ran out first. The index's head has a commit word and a count of the waits for a name ([Bell](bell.md)): a wait counts itself before it first looks, sleeps on the word while the name is not there, and looks again when a commit moves it; a commit (a writer's `commit` or `put`, a page the Keeper put out) moves the word and wakes the waits only where one is counted - one load where none is - and one that came before the count is seen by the look after it. A commit of another name costs a waiting reader a look. It blocks, serving meanwhile, where the thread may (`mayWait()`; elsewhere it throws `CannotWait`, naming `waitForAsync`, and at once over a cache whose memory is not shared, where no other thread commits); `waitForAsync(name, timeoutMs)` answers a promise of the same on the event loop. The word is in the shared index, so a reader of a [remote keeper](remote.md) waits the same way.
- A reader holds a body past a call in two ways: a `read` that returns a promise, and `keep`. A thread that ends holding one would keep it for the run, so a reader opened with its thread's identity (`createReader({ shared, keeper, identity })`) writes each into an entry of its own, in a range the keeper makes for the identities' places (`openKeeper({ readers: { places, slots } })`: `places` as many as the identities' table, `slots` the long holds a reader has at once, a `RangeError` past them). `identities.gone(id)` takes the thread out of every record it held so (the keeper's `entriesTakenOut`); one it was halfway into or out of, which nothing can tell, is left as it is and counted (`entriesUndecided`), never counted twice. Its own leave after that is refused (`figures().leavesRefused`); `reader.close()` lets every long hold go - its own: two readers of one identity (two `reader()` calls on one memory) claim each entry of the place in its word's one step, so neither writes over the other's, and a close leaves only the holds of its reader. A reader with no identity tracks nothing.
- A synchronous `with` writes no entry: the hottest read path stays a load and an exchange. A thread terminated inside its callback leaves its reader count held for the run - the count names no thread, and taking it back by time would take bodies from readers that are only slow - shown in the keeper's `entered` and in `release`'s `waiting`. The window is the callback's microseconds: a bounded risk, as `gone`'s bound is.
- A new Reader receives `keeper.shared` once, whenever it joins: every body, placed before or after, lies in that memory. Invalid cache layouts are refused.

## Writing and ownership

`reserve(name, length, flags)` gives a writable view, or null; `commit(name)` publishes it. `put(name, bytes, flags)` combines reserve, copy and commit. `abandon(name)` returns an uncommitted reservation: its room is the Keeper's again before it next places anything (a reserve, a raise, a take of the account), or at a sweep that reaches its record, and a bit in the index names it so the Keeper gives it back without walking every record. The same holds for a body written anew while it was read, once its last reader leaves, and for a writer a newer write of its name overtook: no body is moved for room that was let go of. `flags` is one word made by `reserveFlags({ onlyCopy, disk, idle })` (0, the default, is none of them): a writer makes it once for a kind of body, not at each write, so a write makes no options object. A `put` makes no object of its own; a `reserve` makes its view, which a read of the body hands again while it lies where it was written. A reservation's view lies in shared memory: a writer may hand it to other threads to write parts of it (a frame's stripes), the reserver the one that commits. The commit is a compare-and-swap on the reservation's mark; it neither waits for those other writes nor orders them. The reserver must wait for every delegated writer's completion (a message, a count) and check that the result is still current before it commits; until they have stopped, the body's room is not given back or reused (`abandon`, `release`, `writerGone`, `abandonAfterMs`). A timeout is not proof that a delegated writer stopped. The keeper's writer of the reservation stays the thread that reserved it; the others write memory it owns.

A refused Keeper reservation leaves the previous body as it was. A granted one replaces it; abandoning the replacement leaves no body. Room is made only where a block can be formed: an impossible request does not evict unrelated bodies for no result. When no body can leave (all reserved, read or only copies with nowhere to go), the walk that found that is not repeated within the same millisecond of the Keeper's clock: reservations refused meanwhile cost one look each, and a body that becomes free to leave is found from the next millisecond. A walk made while a reservation held its own name's body (which it never displaces for itself) is remembered only for that request: for another name's, that body may leave. Where bodies could leave but formed no block for a request, only the same request (block size, the name's own record) is refused that way within the millisecond; a smaller block is looked for afresh.

### Urgent room

Room that must be had - a block a read waits on, which has nowhere else to go - is asked with `{ urgent: true }` (`reserve(name, length, flags, { urgent: true })`, `put(name, bytes, flags, { urgent: true })`, `hold(name, length, { urgent: true })`). It makes room as every reserve does, by the Keeper's one eviction: the least recently used bodies cold to the disk where there is one and they may go there, away where they may be made again. A refused Keeper reservation says why in its place (`P_ID`, negated: 1 larger than the budget ever holds, 2 no record for the name, 3 the bodies that would make room are busy, 4 the disk refused a body that could leave only through it, 5 nothing that could leave by itself makes room), which the remote keeper carries. Where they are busy - read, written, being moved, let go of and not taken back yet, or passed over by the millisecond's remembered walk - an urgent reserve asks again, asleep on the index's commit word between (a commit wakes it, otherwise the Keeper's next tick: a reader's last leave moves no word, so its body is found by asking again), a second at most, serving meanwhile as every blocking wait does. It answers a view, or throws `NoRoom`, a `RangeError` whose `reason` says why: `'large'`, `'record'`, `'disk'` and `'nothing'` at once, as waiting cannot help; `'busy'` once the second ran out; `'cannot-wait'` at once on a thread that may not block (a page's own) or a cache in memory not shared, where they are busy. It is counted `refused` as a null would be, and never makes a buffer of its own. A refusal's why costs the Keeper a walk of the records once a millisecond at most, as its walk of the oldest does. Once a pack has opened, a write goes on in it past `packBytes` while the next opens, so the only wait that cannot end is a Keeper's first pack still opening when its own thread reserves urgently: the open ends on a turn of the loop, which the wait does not give, and an only copy that must go to the disk for room waits the whole second, `'busy'` (`figures().packNotOpen` counts it). Await `keeper.ready()` first, or reserve urgently from another thread than the Keeper's.

A reservation is its writer's until it is committed, abandoned, or its writer is gone. A thread that reserves through a remote keeper gets a writer of its own (`keeper.newWriter()`, passed to `answerKeeper({ writer })`); once the host knows that thread has stopped (its worker ended), `keeper.writerGone(writer)` takes back what it reserved and did not commit, and the memory it held. The Keeper keeps which writer reserved what only while it is written: one committed or let go of in the shared words is forgotten as a sweep passes its record (`figures().writerReservations`). Never by time by default: a writer slower than any span would write on into the room given to the next body. `abandonAfterMs` sets such a span for a host that wants one; past it the next sweep takes the reservation back, and **its writer must have stopped**. A late `commit` or `put` returns false; a stale placement handed back to a Reader is refused. A commit that a newer write of the same name overtook (another writer's reserve came after it) returns true, since the writer was in time and writing again would overwrite the newer body; the name holds the newer one, and the Reader counts it (`figures().superseded`).

An idle hot body goes by the Keeper's `coldAfterMs`: to the disk, or away when it has nowhere to go. A sweep cools 4 MiB of idle bodies, the rest at the sweeps after: a sweep is the Keeper's thread's, between the calls it answers (20000 bodies of 4 KiB cooled at once held it 112 ms; a pass of the bound, 7 to 27 ms). A body larger than that goes to the disk 4 MiB a sweep while it stays hot and read where it lies, its room in the pack taken whole at the first part; it is cooled in the sweep its last part is written (a 256 MiB only copy held one sweep 339 ms; a part, about 10 ms). Written anew, dropped or given room for meanwhile, the parts written are dead on the disk, no more of it is written, and nothing of the old body comes back; a `save` or a cooling meanwhile finishes the way it is on rather than writing it again, and `close` ends it. Room wanted now is made past that bound: a reserve's, for the body it admits alone, and a take of the account's (`makeRoom`), for that take. A sweep's scan is itself a pass: it looks at 16 Ki records from where the last stopped and resumes after the last it saw (`figures().sweepRecords`), so an index of a million records is walked over a minute of sweeps rather than one, and a record it has not reached keeps its state until it comes round again. `idle: 'stay'` on `reserve` or `put` keeps such a body hot however long it is idle; it leaves only when its room is wanted, as the least recently used. That suits a body read again long after it was written (a translator's function, at a relink). The policy is the run's: a body read back from an earlier run's disk goes by the idle rule.

A take of the account asks for room once (`makeRoom`), and is made whole or refused. The counts tell which refusal it was: past the limit or the kind's ceiling asks nothing (`roomAsked` stays), and a take the bodies that can leave cannot cover even all gone is `roomRefused`, `roomFreedBytes` saying what was given back ([Account](account.md#reading-a-refusal)). It weighs the records to choose what goes, so its time grows with the index. Packing the names, flushing every changed pack, reclaiming disk room and compaction's part are not under the pass's budget, and `save` and `close` walk the index. A sweep's own bound is 16 Ki records and 4 MiB cooled, with the rest of its work outside it.

`KeeperCalls.reserve(name, length, flags, place)` answers true with the whole placement written into the caller's `place`, an `Int32Array` of `PLACE_WORDS` words (`P_ID`, `P_SEGMENT`, `P_OFFSET` - the body's place in grains of 512 bytes, which `wordPlace` reads - and `P_MARK`), or false where room was refused: a Reader hands the same `place` to every reserve, so a reservation makes no object on either side. The mark identifies the particular reservation.

## Disk policies

A recreatable body may go away when there is no room. An `onlyCopy` body is not discarded merely for eviction. Explicit replacement, release and drop are different operations.

| `disk` | Behaviour |
| --- | --- |
| `kept` (default) | May go cold on disk and be named in the saved index for the next run. |
| `run` | May go cold on disk, but is not named in the persistent index. |
| `never` | Never written to disk; a recreatable idle body can be discarded, an only copy stays in memory. |

## Pages put out and read back

The keeper is a page file too: `keeper.evict(name, view, flags)` writes the bytes of `view` to the disk as `name`'s cold body from where they lie, in memory it does not place (a page of a machine's RAM, any shared or plain memory), and once it answers true the caller may use that memory for something else. `keeper.restore(name, view)` reads `name`'s body back into `view`, which is as long as the body: from the disk where it is cold, from its segment where it is hot. `keeper.drop(name)` forgets it when its place no longer needs it (a page freed). `evictAll(names, views, flags)` puts out pages that go together: as many as the keeper's piece of 1 MiB holds go in one write, from where they lie when they lie one after another in one memory (no copy), else gathered into the piece. It answers how many are out, counted from the first: the rest are not, and are asked again on their own, so nothing is written twice. A batch that runs past the open pack while the next one is still opening goes on in the open pack (below), so it is not cut short for want of a pack. A name twice in one batch is refused before anything is written.

A page put out is its name's only copy and is on the disk: never let go of for room or age, never moved into a segment unless a reader asks for the name (`with`, `raise`), and dropped only by `drop` or put out anew under its name, which makes any body the name had before no longer its. `flags` is 0, a page the saved index names for the next run, or `reserveFlags({ disk: 'run' })`, a page of this run only; any other flag is refused. Both are synchronous on the keeper's thread, as `save` is: the page is in its pack once `evict` answers, and the pack is flushed by the next save. A page is its name's only once all of it is written: false from `evict` (and a page `evictAll` did not count) is the index with no room for the name or a disk that would not take the page now (a pack not open yet, a failure, counted), and then the page is not out, its memory still holds it, and any body the name had, hot or cold, is still its. False from `restore` is a name with no body, or a disk that could not give it back (counted as a raise is). `figures()` counts `pagesOut`, `pagesOutBytes` and `pagesIn`. A page dropped is gone from the disk at once: its copy is never read again and the next save leaves it out of the index; its bytes in its pack are dead, reclaimed as any pack's are ([Pack reclamation](#pack-reclamation)): the pack bodies go to is let go of once it is full and dead. Through the remote keeper a page is a range of memory both sides share ([Remote keeper](remote.md)).

## Owners and prefixes

Choose a prefix with a delimiter for an owner's resources, for example `texels/root-42/`.

- `keeper.under(prefix)` reports bodies and bytes under the prefix, and of those in memory their bytes (`hotBytes`) and the room they take (`placedBytes`): the difference is what rounding to grains costs that owner. `figures()` gives the same for the whole cache (`placedBytes`, `roundingBytes`).
- `reader.names(prefix)` lists the names under the prefix that have a body committed - hot, cold or being moved, what `look` finds: nothing reserved and not committed, no memory held, nothing dropped - read from the index in place on any thread, with no call to the Keeper. It walks every record the index counts (no order to cut it short: records are reused, and the table is by hash), comparing the prefix unit for unit where the name lies and making a string only of a name that matches; it answers in no order, each name once, unit for unit (a lone surrogate included). It is not a snapshot: each name had its body when its record was read, and one committed or dropped during the walk may be in it or not. A walk the Keeper's packing of the names crossed is walked again, and one begun during a packing waits for its end.
- `keeper.release(prefix)` drops those bodies together, whoever put them, in memory and on the disk, including only copies, and reports what was there (`bodies`, `bytes`) and how many are still read (`waiting`): `bodies - waiting` went at once. A reader drops by a prefix with `reader.dropPrefix(prefix)` (its Keeper calls' `release`, which the remote keeper's have), the same answer. A body read when it is dropped, by `drop` or by a prefix, is found by no reader from then on - its name leads to no body, its copy on the disk is dead and the next save says the name gone - and its room goes when its last reader leaves, a read holding it until its promise settles included (`figures().droppedRead`). Where the index has no record left to lead the name to, the body is only marked, found until its readers leave, and goes at the sweep after (`dropMarked`). A reservation under the prefix never committed, and memory held there (`reader.hold`), are taken back at once, their room given back and a late `commit` failing: the owner going is their writer going, and the sweep never takes held memory itself.

Prefixes are literal string prefixes, not path or glob expressions. `figures()` includes release counters. Its `segments` and `segmentBytes` are the segments holding memory now, `segmentBytesPeak` the most they held at once; `segmentsMade` and `segmentsLetGo` count every segment taken and given back, `segmentFailures` the ranges the memory refused. `roomAsked` counts takes of the account that asked for room, `roomMade` those it was made for, `roomRefused` those it was not; `roomFreedBytes` is the budget `makeRoom` gave back. `sweepRecords` counts the records sweeps have looked at.

## Persistence and recovery

`save()` is the explicit blocking write: unlike a sweep's bounded pass, it writes every hot body lacking a disk copy, flushes the packs written since their last flush (as `sweep()` does) and saves the index of persistent bodies, and answers once the disk has taken them. False can mean some bodies remained in memory; a failure is not an all-or-nothing transaction over the entire live cache.

The index is a binary base followed by checksummed deltas. A save appends changed names, writes nothing when nothing changed, and periodically writes a base to the other index file. A torn index write leaves the last complete save readable. Legacy JSON indices (0.9.0 and earlier) are supported.

Packs open behind a promise, as files do on OPFS. The keeper opens its first pack as it opens, and the next one as each is taken; an open ends on a turn of the loop, which a burst of synchronous writes on the keeper's thread (a page-out of many, `evict` and `evictAll` on a frame's slow path) does not give, so a write that finds the next pack still opening goes on in the open one past `packBytes`, as far as an offset reaches (2 GiB): a synchronous put-out never meets no pack open once one opened. Where none is open - the first not yet, or a pack's open failed, counted in `diskFailures` - a body that would go to the disk stays in memory, and a put-out is refused, counted in `packNotOpen`: the frames keep the page resident (`evictFailed`) and nothing is lost. `await keeper.ready()` settles once no pack is opening and answers whether bodies can go to the disk now (false with no disk, after `close()`, or where the pack failed to open, counted in `diskFailures`): a run that puts and saves at once awaits it first.

`readSaved([indexA, indexB])` reads the saved index without opening a Keeper or writing. Use `INDEX_FILES` for the filenames and `packFile(n)` for pack names. It reports packs and a map of named `{ pack, offset, length }` bodies, or null if neither index is valid. Validate bodies against actual pack files when reading them; the index describes the last save, not current in-memory state. Invalid entries are excluded.

An only copy leaves memory only once its copy is flushed; a sweep or a reserve that cools several writes them all, flushes each pack they went to once, and then lets them go (all hot again where that flush fails). A short write counts as failure. After a failed pack flush, copies written since its last successful flush are not trusted: hot bodies can be written again and recreatable cold bodies can be lost (`lostOnDisk`). A short read of a cold recreatable body loses it; an only copy remains cold and the read is counted as a failure. On a subsequent open, entries outside the file are skipped (`skippedEntries`).

If reading an index file throws or returns short, opening the Keeper rejects and leaves the disk alone. The application may retry later or run with `disk: null` rather than overwrite a store it could not inspect.

## Pack reclamation

Packs with less than a quarter of their file occupied by live bodies are compacted: remaining bodies are appended to a current pack, including hot bodies with a persistent copy. A sweep moves at most 1 MiB past its first body; the rest moves at the next sweeps. A subsequent save releases packs with no remaining references, unless a recoverable index still names an only copy there.

Files are removed when the Disk provides `remove`, otherwise truncated. `figures()` counts a pack let go of in `packsRemoved` at once, its bytes in `reclaimedBytes` only once its file is gone, and the packs let go of whose file is not gone yet (a removal pending, or one the disk failed, left to the next run) in `going`: such a pack takes no write from the moment it is let go of, and its bytes stay counted on the disk (`figures().diskBytes`, against `diskBytes`) until its file is gone, as the file still holds them. Indexes track packs still opening or pending removal so that failed removals and crashes can be cleaned up on a later run. Pack numbers are allocated beyond those named by either recoverable index. Opening a store also releases unreferenced packs, including bodies written for the previous run only. A Disk that provides `names()` (the files it holds) has every `pack-N` file no index names let go of as the Keeper opens, counted in `strayPacks`, and no number given that such a file had: a run that ended before a save listed a pack it opened leaves one. Without `names()`, such a file is cut when its number is reached again.

A pack a copy could not be read from (the read threw, or an only copy came back short) is set aside for the run (`packsSetAside`): compaction does not try it again at every sweep, and a raise of a body there still reads its own copy.

When disk writes are refused, the next sweep attempts to reclaim the least recently used pack that contains no only copy, discarding recreatable bodies to make room for newer ones.

## Closing and failure contracts

`close()` saves and releases the files, and answers whether that save was whole (false where a body is lost, `lostAtClose`); a close after it answers the same. The Keeper can continue in memory-only mode; `close` lets go of the files, not of memory: its segments are let go with the keeper and its readers. Hot bodies remain; cold persistent bodies belong to the next run. A cold only copy not named by a complete save is first raised to memory if possible, evicting recreatable data as needed; failures to fit are counted as `lostAtClose`.

Disk callbacks run during Keeper operations; do not call Keeper methods recursively from them. Their failures are counted (`diskFailures`).

Only one Keeper may manage a directory. OPFS sync handles lock files; custom Disk implementations without locks require the host to enforce this constraint.

## Limits

| Setting | Constraint |
| --- | --- |
| `budget` | Finite nonnegative byte budget for hot bodies, in an account of the Keeper's own; with `account` ([Account](account.md)), the segments are its kind (`kind`, `cache` by default), bounded by its ceiling or the account's limit, and `makeRoom` lets bodies go for the account's other kinds. |
| `segmentBytes` | Power of two, 4 KiB to 1 GiB. |
| `segmentAlign` | Power of two, 4 KiB (the default) to 1 GiB: every segment starts on a multiple of it in the memory, so every body of that length or more starts on one too (a host mapping cached bodies into a program's pages names its frame). |
| `memory` | An arena (`createArena`, or a host's own `{ memory, take, give, holds }`, `holds` the unit a range holds memory in from its take): the one `WebAssembly.Memory` the index, the segments and the Keeper's own account lie in; without it the Keeper makes one of its own, and one the engine refuses (no room: a process under `ulimit -v`) is a `RangeError` naming the size asked, the engine's error its `cause`. |
| `diskBytes` | Nonnegative, `Infinity` by default: the packs' bytes on the disk at most. A body whose write would pass it is not written, as one the disk refused, counted as `diskFull`: an only copy stays hot, a body that may go goes; pages put out together (`evictAll`) are written as far as it has room, one at least. A memory's keeper has `limit - hot` ([Memory](memory.md)). |
| `packBytes` | Positive, below 2 GiB: the size at which bodies move on to the next pack once it is open; while it opens the open pack takes them past it, to 2 GiB. |
| Body length | Positive integer, within the budget and below 2 GiB (`refusedLarge`). A body larger than `packBytes` takes a pack of its own on the disk, or follows in the open one while the next opens. |
| Idle and reservation spans | Below half the 32-bit millisecond clock range (about 24.8 days). |
| Names | Strings only; 2^20 names and 2^25 UTF-16 units held at once. |

A name dropped, with no copy on disk and nothing owed to the next save, leaves the index at the next sweep: its record is reused for another name, and once dead names are at least 64 Ki units and as many as the live ones, a sweep packs the live names together (`figures().namesPacked`). The index is sized by the names held, not by every name a run wrote. A reader that remembered a name gone misses; it never reads the body of the name its record went to. Retired records can be reused after their readers leave. The budget refers to hot body segments, not total process RSS or index storage.

## A memory grown by another thread

A shared `WebAssembly.Memory` grown by one thread can still hand another its old, shorter buffer, even after an atomic handshake with the grower: V8 refreshes it at that thread's next interrupt (node 22: 1 to 3 of 2000 grows seen short right after the grower said so). A view made over it is cut at the old end: a reservation handed back as a view of 0 bytes, a lent range read short. Every place a thread reaches memory another may have grown asks again where it looks short (`memory.grow(0)` refreshes the buffer): the reader's views of bodies and reservations, the index's views, a lending's copies and borrows, the frames' pages, the pages' account and the grow it makes, the remote keeper's pages. A place past the memory as it truly is throws; a view shorter than asked is never handed.

The rule is exported for a program's own views: `viewReaching(view, memory, end)` answers the view to use as far as `end` - the caller's own where it reaches (one length compare, the memory not read: as cheap as no check), and only where it falls short a view of the same type made again over the memory, asked again where that looks short too, or a `RangeError` for a place past the memory. `bufferReaching(memory, end)` answers the memory's buffer as far as `end` under the same rule, for a host that needs no view; `reaches(memory, end)` is the boolean, and reads the memory's `buffer` each call. A memory that is not shared is never grown, since its `grow(0)` would detach every view. The caller keeps the view it is answered and goes through it at every view over memory another thread may have grown, not once at the thread's start: the memory can grow again at any time.

## Pages of one memory

`openPages({ memory, at, first, count })` opens an account of pages `[first, first + count)` of a
shared `WebAssembly.Memory` (one not shared is refused at open: a grow detaches its buffer), 64 KiB each, kept as a lock word and two bit sets at byte `at` of the same
memory (`pagesAccountBytes(count, spaces)` long, outside those pages, in what the memory holds already; `spaces`, the spaces of frames it keeps three words for - a process each, the pages its frames hold, its commit charge and the word's epoch - is chosen when it is made, 64 by default, and every opening says the same; its commit limit, in pages, is set by `setLimit` (`createMemory` sets it), none until then: [Frames](frames.md#commit)).
Every thread that holds the memory opens it the same way and takes from it with Atomics, so no
page is taken twice. `take()` takes the lowest free page, `takeRun(length)` the lowest run of
`length` pages free, `takeAt(page, length)` the run from `page` where all of it is free (a
machine's range grown goes on in the pages after its own), `give(page)` gives one back. A page past the memory's length grows the memory
to it first, under the account's lock, so the memory holds what was given and no more: the system
counts what was given, never the most the memory may hold. A thread's views made before the memory
grew are made again once it reaches past them. A page given before comes back marked (`given`): its
bytes are the last holder's, and the taker zeroes it where that matters. A memory just made is
zero, so a new account needs nothing written.

A thread can end at any point, between any two of its stores (a worker terminated), so nothing it
holds is left nobody's. Each page has a word that is its truth, changed in one atomic step: 0
free, its taker's opening id while taken and not placed, placed once its taker says it placed it
where it keeps it (`placed(page, length)`). An opening's id is its thread's identity
(`openPages({ ..., identity })`, [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)),
and every call that changes the account checks the identity's fence first. The bit set of pages
taken is a hint for finding free pages fast, set after the word and mended by whoever finds it
stale, and the counts are kept beside. The grow lock holds its taker's id while it grows the
memory. Whoever owns a thread that is finished says it gone, stopped or not: `gone(id, recorded)`
fences it, waits a bounded time while it holds the grow lock, then breaks it (a grow is one call,
so nothing is left half done) and gives back the pages it took that nobody keeps. The rule is that
whoever owns the account says which pages it keeps: through `placed` as it records each, or
through `recorded(page)` when `gone` asks - a page the dead thread took that the owner records
(the frames pass the pages their own words record) is kept, the rest go back. A taker that does
neither loses its pages to a `gone` of its id. A page placed that is to be given back is taken
again first (`retake(page, mark)`: placed to the giver's id), so a giver that ends before it gives it
leaves it its own, which its `gone` gives back; `retake(page)` with no mark takes back a page placed
with none, for an owner whose own record says the page is its (a space's state page, by its page
word). `gone` makes the hints and the counts again from
the words. `figures()` says, from counters, who holds the lock, how many locks were broken and
pages given back, and how many pages are taken and not placed now. That last count is made again
by `gone` while other threads may be taking pages: it can be off by the takes made meanwhile,
until the next `gone` - a figure, never what a page is. `pageArena` places each range as it hands it to the keeper.

`pageArena(memory, pages)` is an arena whose ranges are runs of those pages: a keeper opened on it
(`openKeeper({ memory: pageArena(memory, pages) })`) holds its index and bodies in the pages a
machine takes its RAM from, all under one account and in one memory. A range takes whole pages,
and one of a page given before is zeroed as it is taken. Its pages are held from the take, so it
says `holds: 65536` (an `Arena` property: the unit a range holds memory in from its take; absent,
a range holds its pages as they are written). A keeper counts every range it takes in that unit -
an own segment, the index's ranges, its disk piece and its own account each to the page - so what
its figures count (`segmentBytes` and `indexBytes`) is the pages it holds, and a budget that has
room is pages that have it. A shared segment holds only the pages its bodies reach: it takes what
its first body needs, and grows a page at a time in place as bodies reach further
(`extend(offset, from, to)`, an `Arena` method: more pages right after a range taken, where they
are free). Where a machine took the next page, the segment grows no more and a body goes to
another, so a body of 512 bytes holds one page of the machine's memory, not a whole segment. An
arena with no `extend` that holds ranges from their take has its shared segments counted whole.
