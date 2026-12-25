# Benchmarks

[Home](../README.md) · [Runnable examples](../examples/README.md)

Measured on 2026-12-25 on Cellar as it goes to 2.1.0 (07ca472), Node.js 24.24.0, an Intel Xeon at 2.30 GHz with 4 virtual CPUs, nothing else running. They are these workloads on this machine, no guarantee for another. What was measured before, with the changes that paid and those that did not, is in [the notes up to 2.0.0](https://github.com/bottlify/cellar/blob/main/bench/notes-2.0.md).

## Against plain JS

The same bytes delivered in the same order, written the way a JS developer would with what the platform gives. `npm run bench:vs-js`, three runs of 9 rounds: the median of the three, and each. "To Cellar" is how many times Cellar's time an arm takes.

| Pair (an operation) | Arm | ns/op (each run) | to Cellar | bytes/op | GCs / 1M ops |
| --- | --- | ---: | ---: | ---: | ---: |
| link ask, one thread (a call of 3 numbers answered) | Cellar | 1 373 (1 341 / 1 373 / 1 386) | 1 | 400 | 7.8 |
| | a promise and a closure a call | 103 (103 / 103 / 106) | 0.08 | 559 | 22.2 |
| link ask across threads, fixed schema (a call of 3 numbers answered by a worker) | Cellar | 1 102 (1 089 / 1 158 / 1 102) | 1 | 104 | 5.6 |
| | postMessage of the arguments, reply on a MessagePort | 33 006 (32 862 / 33 006 / 33 276) | 30.0 | 795 | 38.9 |
| link tellEach, burst of 32 (a burst of 32 calls of 2 numbers handled in order by a worker) | Cellar | 3 976 (3 711 / 4 713 / 3 976) | 1 | 115 | 0.0 |
| | 32 postMessage calls | 87 948 (92 649 / 87 948 / 87 368) | 22.1 | 2 114 | 167 |
| ring 64 B across threads (a record of 64 B written, read whole by a worker and released) | Cellar | 374 (421 / 374 / 357) | 1 | 67.8 | 0.0 |
| | postMessage of a 64 B Uint8Array, copied | 3 734 (3 810 / 3 451 / 3 734) | 10.0 | 67.7 | 0.0 |
| | postMessage of a fresh 64 B Uint8Array, transferred | 5 639 (5 639 / 6 033 / 5 553) | 15.1 | 419 | 17.8 |
| lending 64 KiB (64 KiB handed over, read by the other side, the range safe to write again) | Cellar | 2 588 (2 811 / 2 456 / 2 588) | 1 | 104 | 66.7 |
| | slice() and postMessage, transferred | 17 385 (17 387 / 16 489 / 17 385) | 6.7 | 766 | 956 |
| | structuredClone | 15 382 (15 362 / 19 039 / 15 382) | 5.9 | 814 | 1 222 |
| journal commit 16 B (a record of 16 B kept, the oldest given up past 4096) | Cellar | 38.7 (38.5 / 38.7 / 38.7) | 1 | 0.0 | 0.1 |
| | an object pushed, the array cut at 4096 | 13.2 (13.2 / 13.2 / 13.5) | 0.34 | 61.6 | 2.0 |
| | an object into a ring of 4096 slots | 10.6 (10.8 / 10.6 / 10.5) | 0.27 | 40.0 | 1.8 |
| dictionary intern (a short string interned (1024 held, each looked up again)) | Cellar | 46.7 (43.3 / 47.2 / 46.7) | 1 | 0.0 | 0.0 |
| | Map<string, number> | 11.2 (11.6 / 11.2 / 11.2) | 0.24 | 0.0 | 0.0 |
| stamps over 16 MiB (a 4 KiB write marked; every 16th, the pages written since taken) | Cellar | 127 (127 / 131 / 125) | 1 | 0.0 | 0.0 |
| | a Set of dirty page numbers | 40.1 (38.3 / 42.8 / 40.1) | 0.32 | 87.5 | 0.6 |
| seqlock 16 words (a block of 16 words written and read whole by its reader) | Cellar | 320 (317 / 320 / 321) | 1 | 0.0 | 0.0 |
| | a snapshot object posted | 1 773 (1 773 / 1 768 / 1 809) | 5.5 | 561 | 20.0 |
| cache put and hit 256 B (a body of 256 B put over one of 1024 names, and one found and read) | Cellar | 831 (831 / 818 / 836) | 1 | 19.5 | 1.1 |
| | a Map LRU of ArrayBuffers, 64 MiB | 963 (963 / 899 / 979) | 1.2 | 480 | 21.1 |
| link ask across threads, a string (a call of a short string and a number answered by a worker) | Cellar | 1 351 (1 277 / 1 351 / 1 385) | 1 | 200 | 5.6 |
| | postMessage of an object with a string, reply on a MessagePort | 34 314 (34 314 / 33 900 / 34 534) | 25.4 | 796 | 72.2 |
What crosses to another thread costs 6 to 30 times less through Cellar than through `postMessage`. Inside one thread plain JS wins wherever it has nothing to share: a promise is 13 times cheaper than a link's call with both sides here, an array 3 times cheaper than a journal, a `Map` 4 times cheaper than a dictionary, a `Set` 3 times cheaper than stamps. Those arms hold their data in one thread's heap, and most make garbage for it; Cellar's lies where any thread reads it. A cache put and hit is about as fast as a `Map` with an LRU, at a twenty-fifth of the garbage.

## Memory of a call

![Round trip](latency.svg)

![Memory](memory.svg)

`node examples/memory.mjs`, each arm in a process of its own, the median of three times three runs. The `postMessage` arm copies the samples at each call, the channel's lie in shared memory: two ways to share data, not two costs of one way.

| Work | postMessage | Channel |
| --- | ---: | ---: |
| Small call (100 000) | 37.2 µs | 1.7 µs |
| Collections, caller / worker | 32 / 12 | 1 / 0 |
| Peak resident | 117 MiB | 101 MiB |
| Sum 8 MiB of samples (200 calls) | 4.38 ms | 1.06 ms |
| Worker's collections | 46 | 0 |
| Worker's buffers at the most | 80.1 MiB | 0.9 MiB |
| Peak resident | 207 MiB | 94 MiB |

## Against 2.0.0

`npm run test:bench`: 68 workloads, this tree and 2.0.0 by turns, each value a process of its own. A row is slower only where three looks say so. 48 rows are the same within the measure.

Slower, all of them known and left so:

| Workload | ns now | of 2.0.0 (quartiles) |
| --- | ---: | ---: |
| spans place and give 1 KiB | 185 | 1.04 (1.04-1.07) |
| spans place and give 20 B, alone | 293 | 1.22 (1.19-1.24) |
| cache put past its budget 300 KB, a run's memory | 55 534 | 1.23 (1.21-1.25) |
| pages take and give | 112 | 1.06 (1.04-1.08) |
| frames map 16 frames mapped | 168 | 1.07 (1.06-1.07) |
| frames fault, in its page | 80.0 | 1.10 (1.09-1.11) |
| lend read over 128 lends | 285 398 | 1.05 (1.04-1.06) |
| link askBytes 12 B, one thread | 384 | 1.07 (1.06-1.08) |
Why, from the same workloads run over the commits between:

- **A put past the budget** came at twice its time with places a program's frames own, and was brought down to this since. 45 of its 56 µs are the copy of the 300 KB; the other 8 to 10 more than before are spread over the choice of a place, with no one part to cure. It is the case of a memory that no frames cut up. In one cut up by them the same put took 0.9 of 2.0.0's time in a workload of its own (49 µs for 56, seven runs each).
- **Small spans and places alone:** a segment's lists are found through the memory at each call and hold no old buffer of it: 52 ns more a place and its give, for 65 buffers held before and 10 now.
- **A fault and a map of frames that lie there already:** 7 and 10 ns, come with the window a space may have.
- **The rest,** 4 to 7 in a hundred, came with no one change: each step between is within the measure.

Faster by more than a twentieth:

| Workload | ns now | of 2.0.0 |
| --- | ---: | ---: |
| cache hit 64 KiB | 103 | 0.80 |
| ring stream 16 B across threads | 220 | 0.91 |
| table add wide | 14.8 | 0.61 |
| memory place and give 256 B | 252 | 0.93 |
| memory place and give 256 B, the first segment full | 412 | 0.14 |
| memory place and give 4 KiB, the first segment full | 504 | 0.16 |
| memory place and give 32 KiB, the first segment full | 1 809 | 0.60 |
| memory reach a page new | 139 | 0.49 |
| frames put out and fault back | 8 838 | 0.91 |
| frames own nothing to do | 28.3 | 0.92 |
| lend read over 1024 lends apart | 801 382 | 0.88 |
| link tell 64 B | 884 | 0.84 |
