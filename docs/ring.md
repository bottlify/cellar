# Ring - one-way byte records

[Home](../README.md) · [Bell](bell.md) · [Journal](journal.md) · [Benchmarks](benchmarks.md)

A bounded SPSC ring with one writer and one reader. Each record is contiguous; a wrap marker lets a record start again at the beginning of the ring. Unread records are not overwritten.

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

A ring placed in the run's memory ([Memory](memory.md)) is handed to another thread by its place alone - a number a link call carries: `openRing(ringMemoryAt(memory, at))` reads its capacity and kind from its control words, and refuses a place where no ring lies. Only a ring with its own doorbell is opened so; one given another thread's doorbell is handed whole.

The batch must fit the ring's maximum record size. `reserve(length)` returns an offset or -1 if there is no room. `reserveWaiting` and `reserveWaitingAsync` wait for room; handle timeout before writing if a deadline is supplied. `room()` is the count the reader moves as it frees room, and `roomAsync(seen)` settles once it moved past `seen` (or the ring closed), reserving nothing: a writer on an event loop with records waiting reads `room()` before it tries to write, then waits on it. A writer that waits on one doorbell for everything it is told gives the ring that doorbell as its `roomBell`, `createRingMemory({ capacity, bell, roomBell })`: each room freed rings it too, so the writer waits on one word, not on its bell and the room at once. A [Link](link.md) wires its two rings so; a ring made without one costs a release nothing more. Only one reservation is active per writer. `commit(length)` may publish fewer bytes than reserved; `abandon()` cancels the reservation. Do not access reserved space after committing or abandoning it. `write()` performs the same operation with an intermediate copy.

## Reading and backpressure

- `write(record)` returns false when full. `writeWaiting` blocks; `writeWaitingAsync` is suitable for the page.
- `peek()` returns the next record's view, or null. `release()` returns that record's space. The view is valid only until release.
- `drain(take, most)` reads up to `most` records. Do not invoke `drain`, `peek` or `release` on this ring inside `take`. An illegal release can consume the current record and cause the outer drain to throw rather than free the next one.
- `drainAt(take, most)` is the same with no view made: `take(bytes, at, length)` is handed the ring's bytes and where the record lies in them, valid until it returns; `drain` is it with a view made for `take`. A reader that reads a record's words in place and makes nothing of it (a link) drains this way.
- If a bounded drain leaves records (`held()` is nonzero), continue draining before waiting on the doorbell. A previously published record may not ring again.
- Inputs must be byte views or arrays of integers 0-255; invalid inputs and invalid ring memory layouts are refused.
- An AudioWorklet reads a ring from its `process()` with `drain` or `peek` and `release`, which never wait: its thread renders in real time and must not block, and its scope has no timers for an asynchronous wait. Cellar loads there; it takes nothing from its host as it loads.

## Close and wake protocol

Either side may close the ring. A writer waiting for space or writing after close receives `RingClosed`. The reader is rung so it can finish draining published records. A commit racing a reader's close is never lost unsaid: it returns only where a reader that drains after seeing the close reads its record, and throws `RingClosed` otherwise (the record may be unread).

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
| both | `written()`, `consumed()` | Bytes ever written and ever consumed, counts that wrap at 2^32: where a structure built on the ring (a [lending](lending.md)'s stash) says how far a part of it reaches. |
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

