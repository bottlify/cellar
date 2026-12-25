# Spans - byte spans of one range, any thread's, each its owner's

[Home](../README.md) · [Memory](memory.md) · [Lifecycle](lifecycle.md)

Spans divide one range of a memory into byte spans that any thread places and gives back, each held by an owner: a mixer's sound buffers cut from one arena, a span lent to a worker for as long as it plays, a table of metrics a site. A thread said gone has its spans given back by the same repair the run's memory makes for its own places, so nothing a thread held is lost when it ends - nor a span it lent, which stays its borrower's.

## Example

```js
// The run's thread: spans of 16 MiB in a run of pages of their own.
const sound = run.spans(16 * MiB);
const voice = sound.place(256 * 1024);   // its byte in run.memory, zeros, this thread's
sound.lend(voice, worker.id);            // the worker's until takeBack, its gone, or a give
sound.takeBack(voice);
sound.give(voice);

// A worker: the same spans, opened from their place.
const spans = here.spansAt(placeOfSound);
const mine = spans.place(4096);
```

By hand, in any range of a shared memory ([Placing a primitive](api.md#placing-a-primitive)):

```js
const at = run.place(spansBytes({ bytes: MiB }));
const spans = openSpans(createSpansMemory({ bytes: MiB, memory: run.memory, at }), { identity: run.identity });
```

## Placing and giving

`place(bytes)` answers a span's byte in the memory, at a multiple of 512 from the spans' start (past 240 bytes; a smaller value is packed, below), its bytes zeros, its owner this thread. A span is placed in the smallest free block of a power of two that holds it, and the end of that block it does not take is free again at once: the one allocator Cellar has for blocks of a power of two (`buddy.js`), its lists in the spans' head so every thread places and gives under one lock. Where no free block holds it, `place` throws `NoRoom` (`reason: 'pieces'`), saying the largest free block and the bytes free, and counts it in `figures().refused`; `placeIfRoom(bytes)` answers -1 instead, counted nowhere, for a caller with somewhere else to place it. `give(at)` gives a span back from any live thread, lent or not; a span not placed there throws, where `giveIfPlaced(at)` answers false. `ownerOf(at)`, `lenderOf(at)` (0 where not lent), `lengthOf(at)`, `holds(at)` and `empty()` read the head. `figures()` answers `bytes`, `usedBytes`, `largestBytes` (the largest span a place would find room for now: a free block counted only up to the spans' end, which is not a power of two where `bytes` is not), `largestSlotBytes` (the largest slot free in a slab of this opening's, which a small value of that class takes with no block free; 0 for none), `lent` and `refused`.

## Small values packed

A span takes a grain at least, which a host of many small values cannot afford: a Windows registry's values are 20 bytes on average. `place(bytes)` of 240 bytes or fewer places a slot instead, in a grain of its placer's that holds values of one class of sizes - 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 120, 160 or 240 bytes, as many as fit after the grain's head of 24 bytes (61 of 8 down to 2 of 240). Such a grain is a span of its placer marked a slab, so the one allocator still divides the range: a slab is placed when no slab of the class with a slot free is the placer's, and given back with its last value. A value is at a multiple of 8, its slot's bytes zeros; `give(at)` gives it back from any live thread, `lengthOf(at)` is its slot, `ownerOf(at)` its slab's placer. It is not lent (`lend` throws: a grain shared is no one value's to lend), and `grow` keeps it in its slot (`NoRoom` `'after'` past it). A thread said gone has its slabs given back with every value in them, as any span of its, and the repair makes the slabs' lists and counts again from each slab's class and the bits of its slots, which a change stores first: a thread that ended in the middle of a place or a give, holding the lock, leaves no slab listed twice, a full one listed or a slot free one not, and no slot given while it holds a value. A run's own `place` never packs: a primitive's range starts on a grain.

`figures()` counts `packed` values and the `packedBytes` of their slots; their slabs are in `usedBytes`, so `usedBytes - packedBytes` over the slabs is what packing costs. Measured (`src/spans-packed.test.js`): the 345 values of a 64-bit machine's registry hive, 6746 bytes, take 21 grains, 10 752 bytes (1.6 times; 327 680 bytes as spans of a grain each); 20 000 values of 20 bytes take 512 000 bytes (1.28 times); spans of 16 KiB, enough for the hive, take a head of 1 KiB more. A place and give of 20 bytes costs 131 ns, of a grain's span 171 ([Benchmarks](https://github.com/bottlify/cellar/blob/main/bench/notes-2.0.md#spans-small-values-packed)).

A registry keeps its values in spans of a run of their own, a value a place, the bytes read where they lie through the memory as it is now:

```js
const values = run.spans(64 * KiB);
const at = values.place(data.length);    // a slot of a grain, or a span past 240 bytes
new Uint8Array(bufferReaching(run.memory, at + data.length), at, data.length).set(data);
values.give(at);                          // overwritten with another length: give, place again
```

## Growing in place

`grow(at, bytes)` makes a span longer where it lies, from any live thread, its bytes past the old end zeros. A span lies at the start of the block of a power of two it was placed in, so it grows only inside that block, over grains still free there; past the block, or over a span placed in its tail, `grow` throws `NoRoom` (`reason: 'after'`) naming the block's size and changes nothing. A span is never moved: a caller that needs more than its block places another.

## Lending

`lend(at, to)` makes a span this thread owns `to`'s, its lender kept beside it; only its owner lends it, and a span lent already is refused, as is a `to` that is the lender itself (its span is its own already) or no live thread (an id said gone or held by none: the span would be no one's once its lender went). `takeBack(at)` makes it its lender's again; only its lender takes it back. A span lent is its borrower's to give.

## A thread said gone

The repair of a thread said gone, run under the spans' lock:

- a span it owns is given back;
- a span lent to it goes back to its lender, where the lender lives - else it is given back;
- a span it lent stays its borrower's alone, given back at the borrower's give or gone - or at once, where the borrower is not live either (fenced, its own repair not run yet).

A thread that dies holding the lock - inside a place, a give, a lend - is repaired the way every owned lock of Cellar is: the next thread to take it finds its holder not live, runs the repair for it and breaks the lock (`lockOwned`, [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)). The risk left is the one of the run's places: a thread that died inside the microseconds of a place may leave the lists cut mid-change.

Spans opened by hand (`openSpans`) give their repair to the opening thread's table, as every primitive does, and `close()` takes it off. Spans of the run (`run.spans`, `run.spansAt`, and the run's small ranges) are repaired by the run's own repair, which visits every spans the run placed, on any thread that holds the run's object: a thread said gone on the run's thread has its spans given back wherever it placed them. A run of spans whose holder is gone is held on by a live thread that holds a span of it, and given back once none does ([Memory](memory.md#spans-of-a-run)).

## Layout

`spansBytes({ bytes })` is the range spans of `bytes` take: a head of 128 bytes (its words, the first slab of each class with a slot free), the buddy's lists for the power of two at or above `bytes` (9 bytes a 512-byte grain) and a lender's word a grain, rounded to a grain, then the spans. Up to 1 GiB of spans. Opened over memory that holds none, `openSpans` throws `WrongLayout`.

## Tests

[`src/spans.test.js`](../src/spans.test.js): placed and given by two openings, zeros, `NoRoom`; a lend and its take-back, refused to any but the owner and the lender; the gone of a borrower, of a lender while lent, and of a thread that held the lock mid-place. [`src/spans-packed.test.js`](../src/spans-packed.test.js): slots of one grain, given back and the grain with the last, a value neither lent nor grown past its slot, the registry hive's and 20 000 values' bytes, a churn of random sizes, a refusal, a thread said gone, a memory grown. [`src/spans.itest.js`](../src/spans.itest.js) races four threads placing and giving, half of them small values, each checking its spans' bytes before it gives them (a place made without the lock fails it), and says a thread terminated holding spans gone. [`src/memory-spans.test.js`](../src/memory-spans.test.js): 600 large places in one run; spans of a run of their own; one repair over the small ranges, `run.spans` and spans opened by hand, with a borrower and a lender gone mid-lend.
