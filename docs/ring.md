# Ring - one-way byte records

[Home](../README.md) · [Bell](bell.md) · [Journal](journal.md) · [Benchmarks](benchmarks.md)

A bounded SPSC ring with one writer and one reader. Each record is contiguous; a wrap marker lets a record start again at the beginning of the ring. Unread records are not overwritten. Records of many writers - guest code and host threads alike - to one reader go through a ring of many writers (`createRingMemory({ mode: 'writers' })`, [Words](words.md#the-ring-of-many-writers)), over the same control words, doorbell and wrap.

## Page and worker

```js
// page.js
import { createDoorbell, createRingMemory, openRing } from '@bottlify/cellar';
const memory = createRingMemory({ capacity: 1 << 16, bell: createDoorbell() });
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.postMessage({ memory });
const ring = openRing(memory);
const record = new Uint8Array(8);
const fields = new DataView(record.buffer);
addEventListener('pointermove', event=>{
    fields.setInt32(0, event.clientX, true);
    fields.setInt32(4, event.clientY, true);
    ring.write(record); // false when full; this example drops that event
});
```

```js
// worker.js
import { openDoorbell, openRing } from '@bottlify/cellar';
self.onmessage = ({ data })=>{
    const ring = openRing(data.memory);
    const doorbell = openDoorbell(data.memory.bell);
    for (;;)
    {
        const seen = doorbell.seen();
        const closed = ring.closed();
        ring.drain(record=>{
            const fields = new DataView(record.buffer, record.byteOffset, record.length);
            console.log(fields.getInt32(0, true), fields.getInt32(4, true));
        });
        if (closed) break;
        doorbell.wait(seen);
    }
};
```

The example illustrates the protocol, not a logging benchmark. Close the ring when the application finishes.

## Write directly into shared memory

```js
// recorder.worker.js - ring and commands already supplied by the application
const words = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.byteLength);
const at = ring.reserveWaiting(commands.length * 8);
let end = at;
for (const command of commands)
{
    words.setUint32(end, command.op, true);
    words.setUint32(end + 4, command.argument, true);
    end += 8;
}
ring.commit(end - at);
```

A ring placed in the run's memory ([Memory](memory.md)) is handed to another thread by its place alone - a number a link call carries: `openRing(ringMemoryAt(memory, at))` reads its capacity, its kind and its bells from its control words, and refuses a place where no ring lies. A ring is opened from its place as it was made: the doorbell and room bell it was given (`createRingMemory({ bell, roomBell })`) are recorded where they lie in its memory, so a close, a record and a release ring the same bells on every thread. A bell that lies in another buffer than the ring's is named by no place: such a ring is refused from its place (`WrongLayout`, saying which bell) and handed whole. A ring's control words lie on three cache lines before its bytes (`ringBytes` is its capacity and 192 bytes): those both sides seldom write, the writer's count and the doorbell it rings, the reader's count - so neither side's store takes from the other a line it reads.

The batch must fit the ring's maximum record size. `reserve(length)` returns an offset or -1 if there is no room. `reserveWaiting` and `reserveWaitingAsync` wait for room; handle timeout before writing if a deadline is supplied. `room()` is the count the reader moves as it frees room, and `roomAsync(seen)` settles once it moved past `seen` (or the ring closed), reserving nothing: a writer on an event loop with records waiting reads `room()` before it tries to write, then waits on it. A writer that waits on one doorbell for everything it is told gives the ring that doorbell as its `roomBell`, `createRingMemory({ capacity, bell, roomBell })`: each room freed rings it too, so the writer waits on one word, not on its bell and the room at once. A [Link](link.md) wires its two rings so; a ring made without one costs a release nothing more.

**A wait for room that serves another ring.** A thread that writes into one ring and reads another whose writer may itself be waiting for room - an engine writing commands to a graphics worker that writes answers back - would wait for ever if it only slept on the first: each side waits on the other. Every blocking wait for room (`reserveWaiting`, `writeWaiting`, and the record's) takes `{ serve }` as its last argument: `serve` runs for that wait only, before the thread's servers (`serveWhileWaiting`, [Bell](bell.md#serving-while-waiting)) - before each sleep, the room looked at again after it, a throw ending the wait. The wait sleeps on the ring's room bell, said wanted while it waits, and the ring it serves is made with that bell as its own: `createRingMemory({ capacity, roomBell: inbound })` for the commands, `createRingMemory({ capacity, bell: inbound })` for the answers. Room freed in the first and a record written into the second ring the same word, so the wait wakes on the event itself, with no turn on a timer; the least `sliceMs` the thread's own servers ask still bounds each sleep. A ring with no room bell given a server is an `Error`. The async waits keep their event loop and take none.

```js
const options = { serve: ()=>answers.drain(handleAnswer) };   // made once
const at = commands.record.reserveWaiting(8, Infinity, 8, options);
```

Only one reservation is active per writer. `commit(length)` may publish fewer bytes than reserved; `abandon()` cancels the reservation. Do not access reserved space after committing or abandoning it. `write()` performs the same operation with an intermediate copy.

## A record built in place, its length known at its end

`ring.record` builds one record straight in the ring when its length is known only once it is written - a stream of commands encoded field by field, a value encoded as it is walked - and spills it into further parts where it outgrows the room or `maxRecord`, so a record of any length, several rings long, goes with nothing staged beside the ring.

```js
// writer - a worker encoding a batch of commands
const out = ring.record;
const words = new DataView(ring.bytes.buffer, ring.bytes.byteOffset, ring.bytes.byteLength);
for (const command of commands)
{
    const at = out.reserveWaiting(8);  // 8 contiguous bytes at the record's end
    words.setUint32(at, command.op, true);
    words.setUint32(at + 4, command.argument, true);
    out.wrote(8);
}
out.writeWaiting(texture);             // a run of any length, across parts as they fill
out.end();                             // the last part published: the record's length
```

| API | Behaviour |
| --- | --- |
| `reserve(length, most)` | Room for a field of `length` contiguous bytes (up to `maxField`, `maxRecord` less one alignment, so a first part has room to say its record's length) at the record's end: its offset in `bytes`, or -1 with the record kept as it is, to be asked again. The first reservation that finds room begins a record. A field that does not fit the part held - past `maxRecord`, or past the buffer's end - publishes that part and goes on in the next; one that fits but finds the reader behind waits for room with the part kept, so a record is as few parts as the ring allows. With `most`, up to `most` bytes are granted where the part has them (`granted()`): a writer of many small fields reserves once and writes them in its own loop, as a call per field costs several times the field's store. |
| `reserveWaiting(length, timeoutMs, most, { serve })`, `reserveWaitingAsync` | `reserve`, waiting for room: -1 once its time ran out; serving `serve` meanwhile where given. |
| `granted()`, `wrote(length)` | What the last reservation left to write; the record's end moved past bytes written where it said, no more than it left. |
| `write(run)` | What fits now of a run of bytes, across parts: how many went (0 where the ring is full). The rest goes with a later call from where it stopped. |
| `writeWaiting(run, timeoutMs, { serve })`, `writeWaitingAsync` | All of the run, waiting for room: false once its time ran out, what went still the record's. |
| `length()`, `offsetOf(at)`, `truncate(at)` | Bytes written so far; where byte `at` lies while it is in the part held - a count filled in once known - or -1 where its part went; the end taken back to `at` in the part held. |
| `expect(total)`, `parts()` | Says the length of the record about to begin, before its first reservation, where the writer knows it (a value already encoded, a whole run): a record that spills says it in its first part, and a reader gathering it refuses it before taking any of it where its place is too short. The record must end there: a reservation past it throws, an `end` short of it throws and the record is given up. A record whose length is not said (a stream encoded as it goes) is refused where it outgrows the place, at the part that does not fit. `parts()` is how many parts the last record ended went in. |
| `hold()` | Holds the record about to begin, before its first reservation: within `maxRecord` nothing of it is published before `end` ([a record held](#a-record-built-in-place-its-length-known-at-its-end)). |
| `end()` | Publishes the last part: the record's length. It needs a part held: after a reservation that found no room, `reserve(0)` holds one. |
| `abandon()` | The record given up; nothing more of it goes. |

A part is published as the next one begins, so the reader reads a long record while it is written; nothing published can be written again. Every waiting writer waits as a reservation does (blocking, or on its event loop); a writer that may do neither is answered -1 or a short count, and the record waits as it was left. One record at a time, and not beside a `reserve` of the ring's own.

**A record held.** `hold()`, before a record's first reservation (as `expect`), holds it: within `maxRecord` nothing of it is published before its `end`. Where it meets the buffer's end, what it holds moves to the buffer's start (a copy inside the ring) and goes on there; where the start has no room yet, the reservation answers -1, publishes nothing, and the record waits as it was for a later one - a writer that may not block tries again on its next turn, or waits on `wantRoom`. Every place in it stays the writer's until `end` - taken back with `truncate`, a count filled in through `offsetOf` - and its reader reads it whole in place. One whose length was said (`expect`) within `maxRecord` is placed whole at its start and never moves. A record held that outgrows `maxRecord` goes in parts as any record, and a place in a part published is then a `RangeError` that says so. It is for a writer that takes back what it wrote or fills counts in after, or that may not wait in the middle of a record; it pays in the pipelining a record in parts has, its reader reading a part while the next is written: records held against the same records not held, written with `write` into a ring of 16 KiB and read whole, ns a record, medians of 12 alternated rounds (Node 24, a four-core x86 VM shared with another build): records of 4 to 8 KiB (half the longest to the longest) cost 1594 against 3350 in one thread, where the reader gathers no parts, and 8480 against 4561 across threads, where it reads none of a record until its end; records of 0.5 to 1 KiB 457 against 610 in one thread and 1031 against 743 across threads. A record not held costs what it did.

The reader reads such a record whole or part by part:

- `drain`, `drainAt` and `peek` hand a record that came in parts whole, gathered in a place the reader names: `gatherInto({ memory, at, bytes })`, `bytes` long from byte `at` (a multiple of `align`) of a shared `memory` (a `WebAssembly.Memory` or a `SharedArrayBuffer`) - the reader's, in the run's memory; the ring makes no buffer of its own, which would be memory beside the one store. Each part is copied there and released as it is copied, so a record longer than the ring is read at all; the view, or `peekAt`'s `bytes`, is of that place, valid until the record is released (`take` returns, or `release`). A record in parts read whole with no place named, or longer than the place, is refused and stays where it is: a `GatherRefused` (a `RangeError`) whose `need` is the bytes the record needs - its length where its writer said it (`expect`, `exact` true), refused before any of it is taken; else what it reached at the part that does not fit (`exact` false: at least that), what went before it kept in the place - and whose `place` is the place's bytes, or null where none was named. A reader names a place of `need` bytes or more and reads again. A larger place named then (`gatherInto` again) takes what was gathered with it, and the next read goes on; nothing is lost. `figures()` says the records gathered and their bytes (`gathered`, `gatheredBytes`). Large data goes by a lend ([Link](link.md), [Lending](lending.md)) or is read with `drainParts`, where it lies, gathering nothing. A record that went in one part is read where it lies, as any record.
- `drainParts(take, most)` hands each part where it lies, no copy: `take(bytes, at, length, end)`, `end` `'part'` where more of its record follow, `'last'` for its last part (or a record that went whole), `'cut'` (no bytes) where the record whose parts came before will not be finished. A reader that reads field by field crosses a part's end only between fields: the writer reserved each field whole in one part, and a part's length is what was written in it. A run written with `write` may be split anywhere.
- A record is cut where its writer gave it up after a part went (`abandon`), or went (a new opening of the writer's side begins a record where a part was due), or where the ring closed with it half in. A cut record is never handed whole; `figures().cuts` counts them, for the reader to say what it lost. One reader reads a record one way: a record begun with `drain` and read on with `drainParts`, or the other way round, throws.

**Alignment.** A ring of records lays every record's body, and every part's, at a multiple of its `align`: 4 by default, or 8 with `createRingMemory({ capacity, align: 8 })`, recorded in its layout word so every opening (`openRing`, `ringMemoryAt`) reads it (`ring.align`). `reserve` answers offsets aligned to it, and a field reserved at a length that is a multiple of it, after fields and runs that all were, lies aligned too, in whichever part it falls: a reader views `Float64Array` or `BigInt64Array` elements of a part in place. At 8 a record or a part pays a head of 8 bytes, not 4, and its length rounded up to 8, not 4 - up to 8 bytes more each - and `maxRecord` is half the ring less 8. A ring of bytes has no records and no alignment of its own.

**What may change after it is written.** A place in the record is the writer's only while its part is held: `offsetOf(at)` answers -1 for a byte in a part already published, and `truncate` refuses to go back into one, so a count filled in once known is reserved in the same part as what it counts, or written before it - or the record is held. **In a record held, an offset holds only until the next reservation or write**: either may move what it holds to the buffer's start, so a writer keeps its place in the record (`length()`) and asks `offsetOf` again when it writes there.

The parts are records of the ring: a part's length word carries two flags above any length a ring holds (more parts follow; this part goes on a record begun before it), published by the same count, so the order argument below holds for them unchanged.

## Reading and backpressure

- `write(record)` returns false when full. `writeWaiting` blocks; `writeWaitingAsync` is suitable for the page.
- `peek()` returns the next record's view, or null. `release()` returns that record's space. The view is valid only until release.
- `peekAt()` is `peek` with no view made: it returns where the next record lies - `bytes` (the ring's, or the reader's place a record that came in parts was gathered into, `gatherInto`), `at` and `length` - or null. It is one object, written again by each `peekAt`; what it says is valid until release, as a view is. A reader that reads a record's words in place and holds it across calls (`drainAt` releases each record as `take` returns) peeks this way.
- `drain(take, most)` reads up to `most` records. Do not invoke `drain`, `peek` or `release` on this ring inside `take`. An illegal release can consume the current record and cause the outer drain to throw rather than free the next one.
- `drainAt(take, most)` is the same with no view made: `take(bytes, at, length)` is handed the ring's bytes and where the record lies in them, valid until it returns; `drain` is it with a view made for `take`. A reader that reads a record's words in place and makes nothing of it (a link) drains this way.
- If a bounded drain leaves records (`held()` is nonzero), continue draining before waiting on the doorbell. A previously published record may not ring again.
- Inputs must be byte views or arrays of integers 0-255; invalid inputs and invalid ring memory layouts are refused.
- An AudioWorklet reads a ring from its `process()` with `drain` or `peek` and `release`, which never wait: its thread renders in real time and must not block, and its scope has no timers for an asynchronous wait. Cellar loads there; it takes nothing from its host as it loads.

## Close and wake protocol

Either side may close the ring. A writer waiting for space or writing after close receives `RingClosed`. The reader is rung so it can finish draining published records. A commit racing a reader's close is never lost unsaid: it returns only where a reader that drains after seeing the close reads its record, and throws `RingClosed` otherwise (the record may be unread).

**A side whose thread went.** A browser says nothing when a worker ends, so a writer waiting for room in a ring whose reader died would wait for ever. Each side may be opened with its thread's identity ([identities](memory.md#the-object)): `openRing(memory, { side: 'reader', identity })`, and the writer with `{ side: 'writer', identity }` (the same for `openByteRing` and `openWritersRing`, whose many writers hold no end). The side's end is then held by that identity, as a link's ends are: one opening of a side at a time, a second refused while the first's identity lives, and one said gone taken over by the next. A writer so opened that waits for room - `reserveWaiting`, `writeWaiting`, their async forms, `roomAsync`, a wait that serves while it waits - looks whether its reader's identity was said gone every 100 ms of its wait, from the table of identities on its own thread, whichever thread said it: where it was, it closes the ring and ends with `RingClosed` whose `gone` is the reader's id and `side` `'reader'` (`roomAsync` settles `'closed'`), and every write after throws the same. A writer with room never looks. A record reader samples `ring.bell.seen()` before draining. If the drain finds nothing, `ring.waitBell(seen, timeoutMs)` or `await ring.waitBellAsync(seen, timeoutMs)` waits for the bell and checks the writer's identity every 100 ms while asleep. The timeout is optional and covers the whole wait. On `'closed'` drain once more to read records published before closure. A caller waiting on a different event can check `otherGone()` directly. A side opened without an identity is watched by nothing, as before.

Read the doorbell generation **before** looking for work, and read the closed flag **before** draining. Exit after a drain that followed a close. Looking at the closed flag only after draining can miss a record published just before close. See [Bell](bell.md#doorbell).

## Bytes: a stream with no records

`createRingMemory({ capacity, bell, roomBell, mode: 'bytes' })` makes a ring of bytes, opened with `openByteRing(memory)` on both sides (`openRing` refuses it, as `openByteRing` refuses a ring of records). It is the same ring - the same counts, close, doorbell, room bell, `wantRoom` and waits for room - with no records: what an audio thread reads PCM from, or any parser of a stream.

```js
// writer: a worker producing 10 ms of 48 kHz stereo float at a time
ring.writeWaiting(chunk);                     // all of it, waiting for room
// reader: an AudioWorklet's process(), which must never wait
const there = ring.available();
const at = ring.peek(0, there);               // where the bytes lie; nothing consumed
ring.copy(samples, 0, needed);                // one run in the reader's own Float32Array
const view = ring.viewOf(Float32Array);       // or the samples in place, no copy:
const first = view[at >> 2];                  //   where peek said, by the element's width
ring.consume(used);                           // any count, not a record's
```

| Side | API | Behaviour |
| --- | --- | --- |
| writer | `free()` | Bytes free to write now, less what this writer holds reserved and has not committed or abandoned. |
| both | `written()`, `consumed()` | Bytes ever written and ever consumed, counts that wrap at 2^32: where a structure built on the ring says how far a part of it reaches. |
| writer | `write(data)`, `writeWaiting(data, timeoutMs)`, `writeWaitingAsync` | All of `data` or nothing: false where there is not room now (or by its time). `data` is any typed array of numbers, copied in its own type; a RangeError, nothing held, where the stream is not at a whole element of it. |
| writer | `reserve(length)`, `commit(length)`, `abandon()` | Room for `length` bytes from `bytes[at]`, the offset `reserve` returns; it wraps at the buffer's end (`capacity - at` bytes there, the rest from `bytes[0]`), and the writer writes the two pieces itself. `commit` publishes the first `length` of them. One reservation at a time. |
| writer | `room()`, `wantRoom(wanted)`, `roomAsync(seen)` | As a ring of records': `room()` is the count a consume moves, and a consume wakes a writer waiting and rings its room bell where it wants room. |
| reader | `available()` | Bytes there to read now. |
| reader | `peek(at, length)` | Where the `length` bytes from `at` past the read position lie in `bytes`, consuming nothing: an offset, the bytes wrapping at the end, or -1 where fewer are there. A number, not a view, so a read makes no object. |
| reader | `copy(target, at, length)` | Those bytes (`at` and `length` in bytes) copied into the reader's own `target`, any typed array of numbers, element by element in its type, one run however they wrap, nothing consumed; false where fewer are there, a RangeError where `at` or `length` falls inside an element. A float moves as a number: a signalling NaN may come out quiet, so exact bits go through an integer array of the same width. |
| both | `viewOf(Type)` | The buffer as elements of `Type` (`Float32Array`, `Int16Array`, ...), made the first time and kept: a reader reads samples in place at `peek`'s offset shifted by the element's width. |
| reader | `consume(length)` | Gives the first `length` bytes back to the writer. |
| both | `close()`, `closed()`, `held()` | As a ring of records'. The reader reads what was written before a close. |

The reader's side never waits and never spins: `available`, `peek`, `copy` and `consume` read the counts and the bytes and move the read count, and a consume only notifies. An AudioWorklet can read with it, and the browser gate runs one: a worker writes PCM, the worklet reads it in pieces that are no chunk's with `Atomics.wait` counted, and none is made. Nothing is made per call on `write` (a write that wraps is copied byte by byte, as a view of each piece would be an object), `peek`, `copy` or `consume`.

The bytes are written with plain stores and published by the written count, an atomic store; the reader loads the count before it reads them, and moves the read count, an atomic store, after it read them, which the writer loads before it writes there again. That is the order a ring of records keeps, and the same argument holds: every byte read was stored before the count that published it.

