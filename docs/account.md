# Account - one budget for every byte, the cache's and the rest

[Home](../README.md) · [Cache](cache.md) · [Remote keeper](remote.md)

An account is one memory budget in shared memory, counted by kind and by holder. The Cache's segments are one kind of it; the memory the Cache does not place but must count - a `WebAssembly.Memory`, compiled code, a decoder's heap - is declared to it by kind as well, grown and shrunk through it. Every thread takes and gives back by compare-and-swap on the same words, without asking another thread, so the sum is the program's, whichever thread changed it last.

```js
// the Keeper's thread
import { createAccountMemory, openAccount, openKeeper } from '@bottlify/cellar';
const account = createAccountMemory({ limit: 1536 << 20, kinds: { cache: 160 << 20, guest: Infinity } });
const keeper = await openKeeper({ account, segmentBytes: 16 << 20 });
worker.postMessage({ account });

// a worker, its remote keeper's client at hand (`openKeeperClient`)
const guest = openAccount(account, { room: client.room, onRefused: ({ bytes })=>console.error('no room', bytes) });
if (guest.take(64 << 20, 'guest'))
{
    memory.grow(1024);                  // the take came first; a grow that fails gives it back
}
```

## API

`createAccountMemory({ limit, kinds, memory, at })` makes the memory: `{ buffer, at, kinds }`, the buffer its words lie in, the byte they start at and the kinds' names. Placed as every primitive is ([Placing a primitive](api.md#placing-a-primitive)): at byte `at` (a multiple of 64) of a shared `memory`, a `WebAssembly.Memory` or a `SharedArrayBuffer`, `accountBytes()` long, the range zeroed and nothing written outside it - a machine's or a tab's account in a range of the memory it counts. With no `memory`, a `SharedArrayBuffer` of its own (an `ArrayBuffer` where memory cannot be shared). A Keeper that makes its own account places it so in a range of its memory. `limit` is in bytes, `Infinity` for none. `kinds` names up to 16 kinds, each with its ceiling inside the limit, `Infinity` for none. Post the memory as it is; `openAccount(memory, options)` opens it on any thread, and refuses memory not of an account's layout with `WrongLayout` ([Placing a primitive](api.md#placing-a-primitive)), and one named with other kinds with a `RangeError`.

Every amount is a number of bytes from 0 to what the words count (2^31 - 2 units of 4 KiB); NaN, a negative, Infinity or more is a `RangeError` before anything is counted, in every call and in `openCharge`; so is the `given` of `fits` that is not a finite amount.

| Call | Behaviour |
| --- | --- |
| `take(bytes, kind)` | Room for `bytes` more of `kind`: true, or false and nothing taken. A take past the limit asks `room` once for room for its `bytes`, then tries again; one past its kind's ceiling asks nothing. |
| `overdraw(bytes, kind)` | What the holder cannot do without (the code a program runs) taken whatever the limit and whatever its kind's ceiling: where it fits both, a take like any other; where it leaves the account past its limit, counted (`overdrawn`) and told; where it leaves the kind past its ceiling but the account inside the limit, told (`onOverdrawn`, `overCeiling`) and not counted in `overdrawn`. Never held uncounted, and never past what the words count: that is a `RangeError` and nothing taken. |
| `give(bytes, kind)` | Gives back what this view's holder holds of `kind`; more than it holds is the caller's count gone wrong, a `RangeError` and nothing given. While the holder is held that is its own; a view kept past its holder's `release` throws, and once the number is claimed again counts against the new holder (see `release`). |
| `move(bytes, kind, to)` | What this holder holds handed to holder `to`, the sum unchanged; more than it holds is a `RangeError`, as for `give`. |
| `claim()` / `release(holder)` | A holder no one holds, or -1 where all 127 are held (refused, not shared: the run's holder taken for a process would count it on the run, and its release would give nothing back); every kind a holder holds given back at once (the bytes). A holder is released once nothing takes or gives for it any more - its process ended, its workers gone: its number is the next claim's at once. A view of it used after the release and before the number is claimed again throws (`holder N was released`); once claimed again, it counts against the new holder, which no check of separate words can tell apart. `move` to a holder no one holds, or a holder number past the account's, throws. |
| `heldBy(kind)`, `fits(bytes, kind?, given?)`, `bound(kind)` | What this holder holds; whether `bytes` more fit now (with `kind`, within its ceiling as well), or once `given` bytes (of `kind`, where named) are given back first - one sum, so that what is held over the limit is paid from them before the request; the most a kind may hold, `Infinity` for no bound. |
| `figures()` | `{ limit, used, usedPeak, refused, roomAsked, roomMade, overdrawn, noticeFailures, kinds, holders }` in bytes (`noticeFailures`: observers that threw): each kind's `bytes`, `ceiling` (null for none), `bytesPeak` and takes `refused`; each holder out but the run's, by number, what it holds of each kind. A limit of none is null. |

Options of `openAccount`: `holder`, the holder this view takes for (`RUN_HOLDER` by default); `room(bytes)`, called where a take does not fit: true where it made room (the Keeper's `makeRoom` on its own thread, `client.room` of a [remote keeper](remote.md) elsewhere); `onRefused({ kind, bytes, used, limit })`, a take refused once room was asked for, and `onOverdrawn({ kind, bytes, used, limit, ceiling, overLimit, overCeiling })`, an overdraw that leaves the account past its limit (`overLimit`), or the kind past its ceiling (`overCeiling`), or both; `limit` and `ceiling` are null for none. An observer that throws is counted (`noticeFailures`) and changes nothing: the take is refused or made as it was. `figures().overdrawn` counts the overdraws past the limit only; a kind past its ceiling is `kinds[kind].bytes` above its `ceiling`. A limit or ceiling past what the words count is refused when the memory is made, not cut to it.

`openCharge(account, kind, weight)` takes a holder's part in amounts of any size, a unit taken only where its sum crosses one, each byte counted `weight` times (a finite number above 0): `take(bytes)`, `overdraw(bytes)`, `give(bytes)` (no more than it holds), `held()`. Each changes the charge whole or not at all: a give the account refuses leaves `held()` as it was. A change made from inside another of the same charge - the account's `room` or an observer using it - is an error: its units would be counted against what the charge was about to hold.

## The Keeper on an account

`openKeeper({ account, kind })` takes its segments from the account as `kind` (`cache` unless said), bounded by that kind's ceiling or, without one, the limit; an account that bounds the kind by neither is refused. `openKeeper({ budget })` without an account makes one of its own, its kind's ceiling the budget. Either way `figures().account` is the account's report.

Its own memory beside the segments - the index's records, names and table, the reclaim bits (a bit a record, grown with the records: 128 bytes at first, 128 KiB at the most), the shared segments' room lists (9 bytes a grain), the disk's piece, the list of the oldest bodies it makes room from (12 bytes a record it has room for, grown by doubling, once room is first made: `listBytes`) - is charged too, as `controlKind` (`control` unless said; an account of its own has that kind with no ceiling, and a host's account must name one it has, or the Keeper does not open). It is made before it is charged, so it is taken past the limit where there is no room (`overdraw`), and the room then comes from the segments as for any take; it is settled where it changes - as the Keeper opens, as the index, the names, a list or the disk's piece grows - what making room needs is made and charged before room is weighed, so the weighing holds it - as each segment is made or let go - so `figures()` (`controlBytes`) only reads it, and looking changes nothing.

### What is counted where

| Memory | Owner, lifetime | In the account |
| --- | --- | --- |
| Segments (bodies) | the Keeper, made and let go by it | `kind`, taken before made: refused, or room made |
| The Keeper's own memory | the Keeper, as long as it is open | `controlKind`, charged as made |
| The memory's pages no range lies in (an arena grows a page at a time and gives nothing back to the engine) | the memory's maker: the Keeper's own, or a host's | not counted: a range given back is placed again |
| A primitive's shared memory (a ring, a link, a journal, a table, a doorbell, a channel) | whoever made it, fixed at its making | that maker's to charge, as a kind it names; `memoryBytes(memory)` states the exact bytes, once |
| Calls and records waiting on a side of a link | that side, until sent or answered | not counted: bounded instead (`unsentLimit`, `waitingLimit`; [Link](link.md)) |
| A host's own memory (a guest's, an engine's) | the host | the host's kinds (`take`, `openCharge`) |

`memoryBytes(memory)` answers the exact bytes a `create*Memory` answer, a channel's `SharedArrayBuffer`, or an account memory holds; an account whose words lie in a memory given (`createAccountMemory({ limit, kinds, memory, at })`) is that memory, which its maker counts. It walks every buffer the object reaches, not a list of known fields; a typed array or a `DataView` is its buffer, and a growable or resizable buffer counts the `byteLength` it has now, not its maximum. It counts each buffer once by identity: a link's two sides share their rings and their word block, and a ring may share a doorbell, so adding the sides would charge the same bytes twice. A maker takes that number from the account once, under a kind it names, when the memory is made; a host does not guess a primitive's size with a constant. Its limits are what it is for: it walks plain objects and arrays by their own enumerable fields (a `Map`, a `Set`, a symbol or a hidden field is not walked), its once is within one call (a doorbell given to two rings and each ring charged apart is two charges; charge the doorbell once, with the first, or measure the rings together), and a buffer that grows after the charge is the maker's to charge again as it grows. It is not a process's memory.

A segment given back is the account's at once; whether the engine frees its pages then, or a collection later, is the engine's, so `used` is what is held, not a process's resident size.

`keeper.makeRoom(bytes)` is what a take of another kind asks for: empty segments let go, then the bodies no one reads, least recently read first, each with every other body of its shared segment so that the segment goes (a body of its own segment goes with it), to the disk where it goes there and out where it can be made again. A segment holding a body being read, or an only copy the disk cannot take, stays. It makes all the room the take needs, past a sweep's bound: a take refused with the room there to be had is a program's allocation failed, which the program does not ask for again. True where the account has the room now; `figures()` counts `roomAsked`, `roomMade`, `roomRefused` and the budget given back (`roomFreedBytes`).

### Reading a refusal

A take is refused for one of two reasons, told apart by the counts the account and the keeper keep. A take past the account's limit, or past its kind's ceiling, asks for no room at all: no body's going could fit it. A take the cache asked room for is refused because everything that can leave does not give back enough even all gone.

| What grew | Cause | What to do |
| --- | --- | --- |
| `account.figures().refused`, not `roomAsked` | past the limit or the kind's ceiling | take less, or of another kind; no sweep helps |
| `keeper.figures().roomRefused` | asked, and the bodies that can leave cannot cover it (a body read, a pinned or only copy the disk cannot take, the keeper's own memory over the limit) | no retry helps until that body changes; narrow the take, or let the reader or copy go |

`roomFreedBytes` is what `makeRoom` gave back; `account.figures().roomMade` counts the takes it made fit. `onRefused` is told the kind, bytes, used and limit of every refusal once room was asked for. A refused take takes nothing, so a host retries it whole; it does not give anything back for one.

Urgent room is not bounded: its time is that of the bodies the take needs gone, and it weighs the records to choose them, so it grows with the index as well. A sweep is the bounded work: its scan looks at 16 Ki records and it cools 4 MiB, but the rest of a sweep is not bounded: it may pack the names, flush every changed pack, reclaim disk room or move a compaction part, and `save` and `close` walk the index. A bound on urgent room was measured and not kept (`docs/benchmarks.md`): each call's p99 halved, but every take larger than a pass failed, and a program's allocation is not asked again.

## Limits

| Setting | Constraint |
| --- | --- |
| Unit | 4 KiB (`ACCOUNT_UNIT`): a take is rounded up to whole units, a limit or ceiling down. |
| `limit`, ceilings | Nonnegative bytes below 8 TiB, or `Infinity`. |
| Kinds | 1 to 16, names of 1 to 24 UTF-16 units, fixed when the memory is made. |
| Holders | 128, the run's own included. |
