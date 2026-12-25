# Benchmarks up to 2.0.0, and what was tried

[Home](../README.md) · [Runnable examples](../examples/README.md)

These are measurements of specific workloads on the project's x86 test environment. They are not universal performance guarantees or independent verification. The round-trip, memory, event, batch and remote keeper measurements below were taken again on Cellar 1.1.1 (2026-11-30), with Cellar 1.0.0 run beside them where it says so; every other section names its own version. Keep the environment, library version and metric with each future result.

## Against plain JS

Each contract of Cellar against the same behaviour written in plain JS the way a JS developer would write it with what the platform gives - a promise, `postMessage` over a `MessagePort`, `structuredClone`, an array, a `Map`, a `Set` - not against an older Cellar: the same bytes delivered and the same order kept (a call answered, a burst handled in order, a record read whole on the other side, a copy that stays as it was when handed over). `node scripts/bench-vs-js.mjs [--rounds n] [--only text] [--json]` (`npm run bench:vs-js`): every arm set up once, its workers started and warmed, then timed round by round in one process, the arms of a pair in an order turned each round. Per arm: the median ns an operation over the rounds and its quartiles; the bytes an operation allocates on the calling thread in the steady state (V8's sampling heap profiler, `src/allocation.fixture.js`, a pass after the rounds); and the collections the calling thread made during the timed rounds, a million operations. **A worker's own bytes and collections are not counted**: the profiler and the observer see the thread they run on. "To Cellar" is the arm's median over Cellar's: above 1, plain JS is slower.

2026-12-13, Cellar 2.0.0 not released (`dev` c028b01), Node.js 24.22.3 (V8 13.6), Intel Xeon 2.30 GHz, 4 vCPUs (a KVM VM), 15 GiB, nothing else running: each run alone, load average from 0.13 before the first to 1.35 after the third (the benchmark's own threads). Three runs of 9 rounds; the table gives each row's median over the three runs. GPU, power plan: not recorded (no GPU used).

| Pair (an operation) | Arm | ns/op, median of 3 runs (each run) | to Cellar | bytes/op | GCs / 1M ops |
| --- | --- | ---: | ---: | ---: | ---: |
| link ask, one thread (a call of 3 numbers answered) | Cellar `ask` (value call, both sides here) | 1330 (1326 / 1330 / 1367) | 1 | 384 | 6.7 |
| | a promise and a closure a call, awaited | 108 (99 / 118 / 108) | 0.08 | 559 | 21.1 |
| link ask across threads (3 numbers, fixed schema, answered by a worker) | Cellar `ask`, in place | 1417 (1420 / 1372 / 1417) | 1 | 104 | 0 |
| | `postMessage` of the arguments, reply on a `MessagePort`, awaited | 33651 (32697 / 33651 / 35739) | 24.5 | 804 | 55.6 |
| link tellEach (a burst of 32 calls of 2 numbers, handled in order by a worker) | Cellar `tellEach` | 3834 (4336 / 3109 / 3834) | 1 | 114 | 0 |
| | 32 `postMessage` calls | 130120 (130120 / 118299 / 138174) | 36.0 | 2114 | 222.2 |
| ring 64 B across threads (written, read whole by a worker, released) | Cellar `writeWaiting`, `peekAt` and `release` | 566 (566 / 504 / 575) | 1 | 69 | 0 |
| | `postMessage` of a 64 B `Uint8Array`, copied | 5027 (5104 / 4930 / 5027) | 9.0 | 68 | 0 |
| | `postMessage` of a fresh 64 B `Uint8Array`, transferred | 8247 (7756 / 8349 / 8247) | 14.4 | 419 | 15.6 |
| lending 64 KiB (handed over, read by the other side, the range safe to write again; one thread) | Cellar `lend`, `readInto`, `claim` | 2383 (2322 / 2467 / 2383) | 1 | 104 | 44.4 |
| | `slice()` and `postMessage` with transfer to a port of this thread | 21556 (17873 / 22928 / 21556) | 9.0 | 766 | 755.6 |
| | `structuredClone` | 21815 (22383 / 17962 / 21815) | 9.2 | 812 | 1111.1 |
| journal commit 16 B (a record kept, the oldest given up past 4096) | Cellar `draft` and `commit` | 38.4 (38.0 / 38.7 / 38.4) | 1 | 0 | 0.1 |
| | an object pushed, the array cut at 4096 | 14.0 (13.1 / 14.0 / 14.6) | 0.36 | 62 | 2.0 |
| | an object into a ring of 4096 slots | 11.0 (10.7 / 11.4 / 11.0) | 0.29 | 40 | 1.6 |
| dictionary intern (a short string, 1024 held, each looked up again) | Cellar `intern` | 47.7 (47.8 / 43.3 / 47.7) | 1 | 0 | 0 |
| | `Map<string, number>` | 11.3 (11.3 / 11.1 / 11.7) | 0.25 | 0 | 0 |
| stamps over 16 MiB (a 4 KiB write marked; every 16th, the pages written since taken) | Cellar `mark` and `take` | 121.6 (122.0 / 121.6 / 120.7) | 1 | 0 | 0 |
| | a `Set` of dirty page numbers | 39.3 (40.1 / 39.3 / 39.2) | 0.32 | 48 | 0.6 |
| seqlock 16 words (written, then read whole by its reader; one thread) | Cellar `write` and `tryRead` | 319.0 (318.7 / 319.2 / 319.0) | 1 | 0 | 0 |
| | a snapshot object posted to a port of this thread | 1856 (1830 / 1856 / 1871) | 5.8 | 561 | 17.8 |
| cache put and hit 256 B (put over one of 1024 names, another found and read) | Cellar `put` and `with`, keeper on this thread | 812 (827 / 812 / 805) | 1 | 19.5 | 1.1 |
| | a `Map` LRU of `ArrayBuffer`s under 64 MiB | 875 (866 / 1013 / 875) | 1.09 | 480 | 17.8 |
| link ask across threads, a string (a name of up to 15 characters and a number) | Cellar `ask`, fixed schema, in place | 1895 (2005 / 1770 / 1895) | 1 | 200 | 5.6 |
| | `postMessage` of an object with a string, reply on a `MessagePort`, awaited | 34105 (33688 / 34105 / 36816) | 19.3 | 799 | 72.2 |

What it says. Everything that crosses to another thread - a call, a burst, a record, a snapshot - costs 6 to 36 times less through Cellar than through `postMessage`, and allocates less on the calling thread - a fourth to a twentieth of the bytes for calls and bursts, none for a seqlock's snapshot - except a 64 B record, where a copied `postMessage` makes about as much (68 bytes against the ring's 69); the plain arms also collect far more often (222 against 0 collections a million for a burst, 756 to 1111 against 44 for lending). Inside one thread, plain JS wins wherever it has nothing to share: a promise is 12 times cheaper than a link's value `ask` with both sides in one thread (the link's codec, ring and bookkeeping for a call that never leaves the thread), an array of objects 3 times cheaper than a journal's commit, a `Map` 4 times cheaper than an intern, a `Set` 3 times cheaper than stamps. Those plain arms hold their data in one thread's heap, which no other thread can read; Cellar's lie in shared memory any thread reads in place, under one budget, and make no garbage (0 bytes an operation, where the arrays make 40 to 62 and the `Set` 48; the `Map` makes none either). A cache put and hit costs about the same time as a `Map` LRU, with a twenty-fifth of the bytes. The one-thread `ask` row is the value path; a fixed-schema `ask` across threads, a worker's handoff included, costs about the same as it.

## RPC and memory

![Round trip](../docs/latency.svg)

![Memory](../docs/memory.svg)

`node examples/memory.mjs` - each arm in a separate process, three runs, medians (min-max); Cellar 2.0.0 not released (`dev` d9e5de5), Node.js 26.15.0, Apple M1 (8 GB), 2026-12-17; the machine was not quiet (load average 2.6, other work running), which moves the times and leaves the resident memory and the collections.

| Work | postMessage | Channel |
| --- | ---: | ---: |
| Small call (100,000) | 9.1 µs (8.6-9.4) | 0.7 µs (0.7-0.7) |
| GC, caller / worker | 27 / 21 | 2 / 0 |
| Peak RSS | 87 MiB | 79 MiB |
| Sum 8 MiB of samples (200 calls) | 1.86 ms (1.78-1.98) | 1.17 ms (1.16-1.18) |
| Worker GC | 50 (40-55) | 0 |
| Worker buffer bytes, sampled peak | 72.1 MiB | 1.0 MiB |
| Peak RSS | 170 MiB | 73 MiB |

The same, measured before: `node examples/memory.mjs` - each arm in a separate process, three runs, medians; Cellar 1.1.1 (33add45), Node.js 22.23.5, four-core x86 VM, otherwise idle, 2026-11-30. Cellar 0.5.9 gave the same within a few percent (38 and 2.2 µs a small call; 5.8 and 1.3 ms a sum, 133 and 77 MiB).

| Work | postMessage | Channel |
| --- | ---: | ---: |
| Small call (100,000) | 37.6 µs | 2.0 µs |
| GC, caller / worker | 75 / 18 | 4 / 0 |
| Peak RSS | 86 MiB | 80 MiB |
| Sum 8 MiB of samples (200 calls) | 6.3 ms | 1.1 ms |
| Worker GC | 51 | 0 |
| Worker buffer bytes, sampled peak | 24 MiB | 0 MiB |
| Peak RSS | 137 MiB | 74 MiB |

The small-call caller's eight collections include process startup. The large-data postMessage arm clones a regular typed array; the Channel arm shares the samples and sends their range. This compares two data-sharing strategies, not the intrinsic transport costs of two identical shared-memory protocols. `examples/call-a-worker.mjs` also demonstrates blocking and asynchronous calls.

## Events

`node examples/ring.mjs` - 20,000 events sent to a worker doing 2,000 computation steps, then 2,000 idle round trips. Three runs, medians; Cellar 1.1.1 (33add45), Node.js 22.23.5, four-core x86 VM, otherwise idle, 2026-11-30.

| Work | postMessage | Ring |
| --- | ---: | ---: |
| Busy worker step | 129 µs | 152 µs |
| Idle event round trip | 44 µs | 2.0 µs |

The busy step is the worker's own computation with the events heard between: the two arms lie within each other's spread (three more runs each of 1.1.1 and 1.0.0 alternated: postMessage 134-158 µs, the ring 143-153 µs, the two versions alike). Cellar 0.5.9's ring step of 164 µs against 190 was not seen again. The idle round trips of the ring were 2.0, 4.1 and 2.0 µs: the doorbell's wake varies from run to run; 0.5.9 gave 1.5.

## Batches, including transferable buffers

`node examples/batches.mjs` - same work to build and read each batch. The post arm transfers a buffer and receives it back; Ring write copies from a local buffer; Ring reserve builds directly in shared memory. A GiB per run, at most a million batches, five alternating runs per arm, medians; Cellar 1.1.1 (33add45), Node.js 22.23.5, four-core x86 VM, otherwise idle, 2026-11-30. Each cell is **wall / combined sender and receiver CPU**, µs a batch, CPU spent spinning included:

| Size | postMessage transfer | Ring write | Ring reserve |
| --- | ---: | ---: | ---: |
| 64 B | 5.6 / 9.3 | 0.48 / 0.94 | 0.48 / 0.91 |
| 8 KiB | 9.4 / 16.0 | 4.0 / 7.8 | 3.5 / 6.8 |
| 64 KiB | 44 / 68 | 30 / 56 | 26 / 49 |
| 256 KiB | 166 / 259 | 115 / 214 | 105 / 193 |

Cellar 1.0.0 alternated with 1.1.1, two runs each, gave the same within the runs' spread (256 KiB wall: transfer 159-164 and 152-165, write 104-113 and 101-104, reserve 99-104 and 99-102 µs). The 0.6.1 tables, on Node 26 and 22 under a load of about 3.5, gave the smallest batches about a third less in both arms (Node 22: 3.8 and 0.33 µs) and a 256 KiB transfer of 128 µs; not seen again on this machine.

Transferring a buffer avoids a payload copy. Ring write does copy, and is still faster than a transfer at every size here (0.6.1 on Node 22 measured it slower at 256 KiB). Ring reserve avoids the intermediate copy. Under four additional busy threads on the same four cores, adaptive spin reduced combined CPU time for a 64 KiB in-place batch from 43 to 34 µs.

## Keeper

Historical measurements reported in the 0.10.0 change (`e4ca6ca`): Node.js 22, four-core x86 VM under load about 8, memory-backed Disk, 10,000 records of 4 KiB, 35 UTF-16 units per name. Not an OPFS throughput benchmark.

| Work | Before | After |
| --- | ---: | ---: |
| Save after 50 changes | 19-25.6 ms | 0.35 ms |
| Bytes written for that save | ~577 KB | 2,644 B |
| Save without changes | 19-23 ms | 0.11 ms |
| Sweep | 0.94-1.04 ms | 0.17-0.19 ms |

Flushing only the packs written since their last flush (2026-11-28): a sweep or a save of four packs nothing was written to flushed 4 files each before, none after (`keeper.test.js`, a crash disk counting flushes: 12 flushes over two sweeps and a save before, 0 after). Measured before on Chromium 158, Linux x86 VM, a dedicated worker, OPFS sync access handles of 64 KiB, 50 runs an arm: flushing 1, 8, 32 or 128 unchanged files took a median of 0 ms and at most 0.2 ms, so on that target the change saves calls, not time measured; a target whose flush of an unchanged file is not free (another engine, macOS, Windows) is where it shows.

## Ring and channel

Taken, 2026-12-12: each side's words on a cache line of its own - the words both read and seldom write (closed, layout, capacity, the writer's waits asleep and its want of room), the writer's count and the doorbell it rings, the reader's count and its room count: three lines, `ringBytes` 128 bytes longer. `node scripts/bench-ring.mjs <1.4.3>,<this>` - the same writer and reader workers stream through a ring of each tree in turn, round by round, the order alternated; a round starts once the cores were 90% idle over 300 ms (the machine was shared with other jobs); both sides look again at once where the ring is full or empty. Node.js 24, four-core x86 KVM VM (Xeon 2.3 GHz). Median ns a record of 1.4.3's one line and of the lines apart, and the median of the rounds' ratios with its quartiles: 16-byte records, 40 rounds of 200,000, 449 and 378 (0.85, 0.75-0.95); 64 bytes, 30 rounds, 607 and 499 (0.87, 0.80-0.94); 16 bytes, a reader working 20 steps a record, 30 rounds of 100,000, 502 and 419 (0.91, 0.82-0.95); a writer working 20 steps, 40 rounds, 534 and 557 (1.02, 0.94-1.12). An earlier run of each (30 rounds): 0.81, 0.80, 0.79 and, the writer working, 1.10 (0.99-1.19). A burst of 32 records and its answer 1.06 (0.95-1.14), a reader woken from sleep 1.09 (0.84-1.34): inside their spread. Rounds spread twice and more within an arm; neighbouring rounds' ratios less. One thread, write and drain: 123 against 121 ns. The workloads are also in `bench-workloads.mjs` (`ring ... across threads`).

Stale, 2026-12-12 (taken since, above: measured with rounds of both trees alternated in the same two workers, where this compared runs of their own): each side's counts on a cache line of its own (128 bytes) against all of them on one. 20 M records of 8 bytes streamed through a 64 KiB ring, writer worker and reader both busy, Node.js 22.22, a four-core x86 VM, 8 runs an arm alternated: 3.00 M records a second with the lines apart (2.68-3.09), 3.01 M without (2.79-3.84); a round trip and a call (`examples/ring.mjs`, `call-a-worker.mjs`) within noise as well. Cellar keeps one line. Worth measuring again on arm64, where an Apple M's lines are 128 bytes and false sharing may cost more.

Not taken, 2026-11-26: the writer waiting on `READ` with `ROOM` as its bell, so the reader moves `ROOM` only while the writer sleeps, instead of an `Atomics.add` of `ROOM` at every release. Node.js 22, a four-core x86 VM at load about 2.3, writer and reader on two threads, 10 runs a mode alternated, median ns a record: 8-byte records 381.2 (274-447) against 344.4 (285-404) for the add; 256-byte records 481.8 against 503.8; one thread 187 against 171. Inside the spread both ways. Worth measuring again when the ring's own cost shows in a profile of a run (a record's `Atomics` calls are about 30 ns of it), on arm64 where an atomic add costs more.

Did not pay, 2026-12-12: each side remembering its last look at the other's count, and loading the other's word only where that look leaves too little room or no record. On top of the lines apart, the same method and machine, three runs of 30 to 40 rounds, ratio to the lines apart alone (in one run measured beside each other; in two, each beside 1.4.3, the ratio of their ratios): 16-byte records 1.27 (quartiles 1.13-1.38), 0.96, 1.04; 64 bytes 1.02, 1.12, 1.00; a reader working 20 steps a record 0.97, 0.89, 0.79; a writer working 20 steps 1.02, 0.96; one thread, write and drain, 116 against 122 ns. Not taken: a gain where the reader is the slower side in two runs of three, a loss on the smallest records in one, the rest inside the spread. Worth trying again with a reader that does not look again at once when the ring is empty (it sleeps on the doorbell), where its looks are fewer and each load of the writer's line weighs more.

Did not pay, 2026-12-12: a writer's batch (`batch()`, `flush()`), its records - written, committed, or a record's parts - placed as before and published together: one store of the count and one ring of the doorbell for the batch, a writer finding no room publishing what it held first. On top of the lines apart and the remembered counts, 32 records a batch against each published alone, the same tree, 30 rounds: 16 bytes 418 against 385 ns (1.04, 0.95-1.14), a reader working 20 steps 340 against 359 (0.97, 0.90-0.99), a writer working 20 steps 387 against 381 (1.02, 0.94-1.06); a burst of 32 and its answer, batched, 1.10 (1.07-1.17) of 1.4.3's record by record, as the reader reads nothing of a burst before its flush. One thread, write and drain, 80 against 115 ns. Not taken: the store and the ring a record do not bound a ring between two threads here. Its gate (seeded programs written with batches and without, compared at each read) and its wake tests were written; the code is not kept. Worth trying again where a profile shows the writer's own time a record as the bound - a writer thread busy with other work, on a machine whose atomics cost more.

Not taken, 2026-12-12: ringing the doorbell only where the ring was empty before the record (the writer loads the reader's count after it stores its own, so a reader that found the ring empty is rung). One thread, write and drain, 107 against 115 ns, 81 against 80 with a batch. It breaks a reader that waits with something left: a stream's parser waiting for the rest of a message, a reader holding a record it peeked - each found the ring not empty and is rung no more. Worth trying again only with a reader that says it is about to wait.

Not taken, 2026-12-12: the reader giving room back once for a drain's records, not after each. One thread, write and drain, 93 against 115 ns (57 against 80 with a batch); not measured across threads. A `take` that waits on the writer's thread - a link's handler writing its answer into the other ring while that thread waits for room in this one - would hold every record of the drain unreleased: a deadlock a release after each record does not have.

## Link bytes written where the other side reads them

`scripts/bench-workloads.mjs`'s `link filled 4 to 256 KiB`, both arms in one tree (2.0.0 not released, `optshare` on `dev` a72be3d): a producer fills buffers of 4 KiB to 256 KiB in turn (72.6 KiB on average) and tells each to a reader in its worker, which reads two of its bytes where they lie; a stash of 4 MiB. Own bytes: filled in the producer's own buffer, lent - copied into the stash. Buffer: filled in a room of the stash `link.buffer(length)` took, sent with no copy (where it answers null, about 40 of 120 000 sends, the producer's own bytes). Node.js 24.22.3, a shared four-core x86 VM (load about 2: the two threads of the workload), 2026-12-12. Each cell is the median of the runs' medians (each run 20 000 sends, medians of 5), the runs' range after it, the arms alternated.

| The producer fills by | Runs | Own bytes | Buffer |
| --- | ---: | ---: | ---: |
| `set` from bytes it made | 10 | 5.58 (5.11-5.88) us | 4.57 (4.10-4.91) us |
| `set`, 64 KiB each | 6 | 5.01 (4.41-5.25) us | 4.03 (3.68-4.18) us |
| a store a 32-bit word | 6 | 14.14 (13.53-15.30) us | 11.27 (10.37-12.69) us |
| `fill` | 4 | 6.02 (4.53-8.65) us | 13.83 (13.79-15.54) us |

The buffer is faster in every pair of `set` and of word stores, by about the copy it saves (1.0 us for 64 KiB), past the spread of either arm (the own-bytes runs of `set` lie within 7 % of their median). `fill` is the other way: V8 fills a typed array over shared memory byte by byte, 8 to 9 us for 64 KiB against 1.1 us over a buffer of its own (Node.js 24, one thread, 20 000 fills), so a producer that fills a buffer with one value fills its own bytes. A store a word costs the same in shared memory and in its own; a `set` into shared memory about 1.3 times as much.

## Journal

The Journal copy implementation changed in 0.12.2. Use the matching revision when comparing measurements. In the Bottlify log workload reported in `6f605da`, Node.js 22 on an x86 VM, one million records per run, medians of 11, three processes per arm, writing cost 118-122 ns and reading 182-189 ns per record. The prior per-word atomic copy implementation measured 278-313 ns and 307-325 ns respectively. See the [memory-ordering contract](../docs/journal.md#memory-ordering).

Do not mix these measurements with earlier record-size microbenchmarks: the workloads differ.

A commit's copy of its draft, 2026-12-12: the loop's bound a whole number of words (it was `Math.ceil(length / 4)`, a float the loop compared against), and a record from 96 words copied as one run (`TypedArray.set`). One thread, a record drafted, two fields set and committed, 15 rounds alternated, Node 24.22, four cores at load 2.0-2.2, median ns (quartiles): 16 B 38.4 (38.2-38.6) against 38.3 (38.3-38.7); 64 B 45.1 against 47.9; 128 B 54.4 against 70.2; 256 B 78.0 (74.0-78.2) against 101.0 (98.7-101.6); 1 KiB 114.5 against 252.1; 4 KiB 197.5 against 868.0. A writer of many, 11 rounds: 16 B 50.7 against 51.1, 256 B 86.8 against 108.0, 1 KiB 145.1 against 271.4.

Not taken, 2026-12-12: a record drafted in place, in the room its commit will publish, as `ring.record` builds one. The draft is a `DataView` whose record starts at 0, so in place it is a view made a record: 94 ns at 16 B and 64 B against 40 and 50 copied, level at 256 B, 98 against 254 at 1 KiB (11 rounds alternated, one writer, the same machine). Drafted as an offset into one view of the journal it would cost no view, a new way of writing beside `draft`, and a writer of many cannot have it: its slot is taken at the commit, which may drop the record, and a slot held through a draft would hold the writers a lap on. With the copy above the most it would save is about 2 ns at 16 B and 75 ns at 1 KiB. Worth trying again where a journal's records are long and written field by field in a hot path.

## One memory (1.2) against 1.1.1

The cache in one `WebAssembly.Memory` (1.2.0, `3aed82e` and the commits before it on `dev`) against Cellar 1.1.1 (`0ea0424`), each tree measured by its own script, the arms alternated. Node.js 22.23.5, four-core x86 VM (Xeon 2.1 GHz), load 0.5-1.8, 2026-12-01. Raw values kept with the run, not in the repository.

`node scripts/bench-cache.mjs 9 256,4096,65536` - three processes an arm, nine runs each after a warm-up; the median of the three processes' medians, ns an operation:

| Work | 1.1.1 | 1.2 |
| --- | ---: | ---: |
| `with`, a hit, 256 B / 4 KiB / 64 KiB | 190 / 183 / 202 | 154 / 172 / 171 |
| `put` evicting, 256 B / 4 KiB | 915 / 1,882 | 766 / 1,578 |
| `reserve`, commit, read, 256 B / 4 KiB / 64 KiB | 1,233 / 1,235 / 1,579 | 1,011 / 1,178 / 1,506 |
| `put` over, 256 B / 4 KiB / 64 KiB | 886 / 1,058 / 5,603 | 886 / 1,091 / 4,989 |
| `put` a new name, 4 KiB, six processes an arm | 4,285-4,542 | 3,318-4,465 |

`node scripts/bench-latency.mjs <1.2> --against <1.1.1> --runs 5` - the median of five rounds' p50, µs:

| Work | 1.1.1 | 1.2 |
| --- | ---: | ---: |
| Raise a body from the disk (maintenance) | 9,403 | 1,448 |
| `save` / `close` (maintenance) | 7,288 / 2,623 | 4,335 / 1,537 |
| A sweep (maintenance) / packing the names | 862 / 511 | 447 / 250 |
| Urgent room, a guest's 16 MiB from a full cache | 214 | 173 |
| A sweep over 120,000 records | 1,244 | 958 |
| A write / a raise in the mixed load | 8.8 / 10.2 | 9.2 / 10.5 |

A body raised, saved or closed goes to and from the disk in one write now: every body lies in memory of a fixed length, where 1.1.1 passed a body of a growable segment through the keeper's piece of 1 MiB. The remote keeper (`bench-remote.mjs`, three processes an arm) measured alike in both: 1.8-2.3 µs a blocking reserve over a channel or a link, 18-20 µs an awaited one, the same bytes a reserve.

## Cache put and hit

`node scripts/bench-cache.mjs` - the keeper and the reader in one thread, no transport between them, 256-byte bodies; nine runs per process after a warm-up, three processes per arm, arms alternated. Node.js 22.23.5, four-core x86 VM (Xeon 2.1 GHz), other jobs running (load 2.7-5.6). Each cell is the range of the three processes' medians, ns per operation; within one process the runs spread 10-30%. Allocation per put was sampled separately (V8 sampling heap profiler, objects collected included).

| Work | 0.14.0 | Without the put path's garbage |
| --- | ---: | ---: |
| `put`, the same 1,024 names over and over | 811-939 | 571-728 |
| `put`, 4,096 names through room for 1,024 (every put evicts) | 1,470-1,665 | 991-1,408 |
| `with`, a hit | 198-226 | 211-229 |
| Bytes allocated per put | ~640 | ~110 |
| Collections, 1.8 M puts over the same names | 127 | 28-31 |

What went: a `Map` entry per put (the `Map` shrinks its table on each delete), the reserved view, the buddy allocator's `Set` iterators and resized tables, the `{ segment, offset }` of each placement and a closure per reserve. What is left is the `Place` and the options a reserve sends, both part of the `KeeperCalls` contract. A put into names never written costs 2-3 µs, but most of that is the first touch of a new segment's pages and the segment's allocation, not Cellar's code. A hit allocates only its view.

`node scripts/bench-cache.mjs 9 256,4096,65536` - the same, at three body sizes, with `reserve` (a reserve, a byte written, the commit and a `with` reading it back, over the same names) beside the puts; 1,024 names cycled at 256 B and 4 KiB, 512 at 64 KiB. Nine runs per process after a warm-up, three processes per arm, arms alternated: 1.0.0 (`414627e`) against the reservation as words. Node.js 22.23.5, four-core x86 VM (Xeon 2.1 GHz), other jobs running (load 4.9-6.9). Each cell lists the three processes' medians, ns per operation; bytes are a sampled allocation per operation in the steady state (V8's sampling heap profiler, `allocation.fixture.js`), collections those the nine runs of one process made.

| Work | 1.0.0 | Flags a word, the place the reader's |
| --- | ---: | ---: |
| `put` over, 256 B | 826, 1,094, 827; 126 B; 28 collections | 827, 838, 689; 16 B; 4 |
| `put` evicting, 256 B | 1,151, 1,215, 1,165; 134 B; 15 | 829, 917, 955; 15 B; 2 |
| `reserve`, commit, read, 256 B | 1,191, 1,236, 1,395; 471 B; 71 | 1,244, 1,246, 1,312; 115 B; 26 |
| `put` over, 4 KiB | 1,058, 999, 1,150; 131 B | 1,049, 1,161, 1,045; 15 B |
| `put` evicting, 4 KiB | 1,337, 1,224, 1,138; 131 B | 1,472, 1,565, 1,582; 18 B |
| `reserve`, commit, read, 4 KiB | 1,231, 1,235, 1,236; 474 B | 1,200, 1,232, 1,521; 114 B |
| `put` over, 64 KiB | 5,512, 5,393, 5,785; 131 B | 6,275, 7,031, 6,558; 16 B |
| `reserve`, commit, read, 64 KiB | 1,460, 1,681, 1,485; 473 B | 1,569, 2,131, 1,727; 112 B |
| `with`, a hit, 256 B | 192, 209, 213; 1 B | 158, 165, 180; 2 B |

What went: the options object a reserve was asked with (now the word `reserveFlags` makes once, the record's own flags, which the remote format carries as they are), the `Place` it answered (now written into the asker's own `Int32Array`), the context `room` made at every reserve for a callback it seldom ran, the map entry a reserve made and deleted (kept and changed in place), and the second view a read of a just-reserved body made. What is left: 16 bytes a reserve where the keeper's clock is `performance.now` (its double, boxed), which a clock of whole numbers does not make, and the view a `reserve` hands out (about 96 bytes). The time an operation takes moved inside the spread under this load: the allocation is what changed. A 64 KiB put is its copy's; that scenario alone again, three processes an arm alternated, gave 6.5, 6.8, 6.2 µs (1.0.0) and 6.4, 7.6, 8.0 µs, its rounds spread 10-60%: not explained, and not measured on a quiet machine.

## Remote keeper

`node --expose-gc --max-semi-space-size=128 scripts/bench-remote.mjs` - a reserve of 256 bytes, 3,000 a round, nine rounds after a warm-up, the keeper on the main thread serving on its event loop and the reader's calls from a worker. One process; the median round and the range of the nine; Cellar 1.1.1 (33add45), Node.js 22.23.5, four-core x86 VM, otherwise idle, 2026-11-30. Bytes are the heap's growth over a round, a reserve, on each thread.

| Work | µs a reserve | Bytes, worker / keeper's thread |
| --- | ---: | ---: |
| `keeper.reserve` on its own thread | 0.49 (0.45-1.73) | - / 57 |
| Over a channel, blocking | 2.11 (1.89-4.57) | 41 / 320 |
| Over a link's calls in place, blocking | 2.31 (1.90-5.44) | 185 / 343 |
| Over a channel, each `reserveLater` awaited | 19.0 (13.9-22.8) | 411 / 338 |

The protocol it replaced, JSON over the same channel, measured 26-27 µs a blocking reserve and 52-54 µs an awaited one before reservations became words (three processes, a load of 3.7; its script was not kept in the repository, so it is not measured again). Since then a reserve allocates less on the keeper's thread (320 bytes over a channel, from 478-482; 57 on its own thread, from 201-273): the reservation is a word of flags and the asker's own place. An awaited call costs two turns of the event loops. Heap growth is not a sampling profile.

## Keeper maintenance and pressure

`node scripts/bench-latency.mjs --against <root> --runs 7` - the tree before A16 (`2e75cac`, the parent of `5b9e8b1`) and this tree, both in each round with the order alternated, every arm repeated; seven rounds. Windows 11 on Apple Silicon (4 cores), Node 26.13.1, 16 GiB, otherwise idle. Each cell is the median of the seven rounds' p50, the range of those p50s in parentheses; p95, p99 and max are over the pooled operations of the seven. The script prints every round's raw values and counts as JSON.

Urgent room: a guest takes 16 MiB from a full 24 MiB cache of 64 KiB bodies (no disk), the cache filled again before each take; 100 takes a round. The bounded tree retries the take after a `sweep` until it fits, the same final success as the unbounded one. A 2 MiB take, which one pass makes in both, is the same outcome at the same cost.

| | 2 MiB p50, µs | 16 MiB to success p50, µs | p95 | p99 | max | attempts / sweeps | made |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| Before | 95.0 (81.0-107.0) | 225.8 (153.5-252.0) | 587.9 | 764.8 | 1806.3 | 1 / 0 | 700 / 700 |
| After | 89.5 (78.0-100.5) | 402.4 (343.1-430.8) | 728.1 | 1305.5 | 4430.2 | 4 / 3 | 700 / 700 |

One pass: before 225.2 µs p50, p99 756.4, makeRoom 172.2, p99 686.1; after 75.6, p99 349.0, makeRoom 77.4, p99 312.2. The bound lowers a call's own p99 about twice (756 to 349; makeRoom 686 to 312), while the time to success is 1.8 times longer at p50 (226 to 402) and 1.2 times at p95 (588 to 728). The same-outcome 2 MiB take is 89.5 against 95.0 µs, within the two ranges' overlap. This is the trade: bounded service time per call, not throughput. The after tree made 3 refusals a take (300 a round; 2,100 in the seven rounds), all `roomBounded`; it gave back 1,912,406,016 bytes and looked at 228,813 records a round. The before tree did not count `roomFreedBytes`, `roomBounded` or `sweepRecords`. A take needing more than one pass is the negative result: it reaches success later end to end even as each pass is shorter.

Not kept (2026-11-29): the bound on urgent room. A take larger than a pass was refused, and a program's allocation behind it (a guest heap's growth, an executor's area) is not asked again: a full 64 MiB cache and one take 32 MiB past the free room were made before and refused with the bound (`roomBounded` 1). Urgent room makes what its take needs; the sweep keeps its bound. Worth trying again only with a host that can wait for room rather than fail.

A sweep over 120,000 records (bodies of 16 bytes, none idle), eight sweeps a round.

| | p50, ms | p95, ms | p99, ms | max, ms | records looked at |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before | 6.88 (5.89-13.85) | 8.28 | 8.28 | 15.57 | 120,000 |
| After | 0.88 (0.83-1.84) | 1.77 | 1.77 | 3.24 | 16,384 |

Full maintenance: 10,000 bodies of 2 KiB (20 MiB) cooled to a disk, nine tenths of the names dropped, two 8 MiB only copies, one 8 MiB body kept hot (`idle: 'stay'`), 24 sweeps, a save, four sweeps that pack the dead names, a cold only-copy raise, and a close.

| | cooling p50 | sweep p50 | packing p50 | save | close | cold raise |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 5.57 (3.42-7.26) ms | 1.07 (0.55-1.56) ms | 0.66 (0.33-0.95) ms | 17.66 (11.02-23.38) ms | 7.13 (4.36-10.16) ms | 7.05 (4.16-8.55) ms |
| After | 4.57 (2.34-7.21) ms | 0.61 (0.50-1.33) ms | 0.36 (0.31-0.82) ms | 11.67 (9.00-24.30) ms | 5.57 (2.42-9.98) ms | 4.62 (3.41-8.49) ms |

Both trees wrote 45,645,824 bytes, compacted 2,048,000, packed the names once and removed 5 packs; the after tree looked at 400,120 records. The two trees differ in more than A16 (reclaim and deadlines among them), so this pair records this tree's cost, not a clean A16 comparison. The save and the close are the work outside the 4 MiB and 16 Ki bounds; the packing sweep is the name list's.

Disk pressure: a 2 MiB disk under 8 MiB of 64 KiB recreatable bodies. The writes are refused (97 a round), the bodies the disk cannot take are dropped (128), the same-run save cannot write the index (`false`), and `packsRemoved` and `reclaimedBytes` stay 0. The next open removes the 3 packs no index names, which is where the room comes back. A full disk has no same-run reclaim guarantee; the progress is the next run's open.

The mixed load (hits, writes that make room, a 2 MiB take, a cold body raised, a sweep; 4,000 rounds) moved within its run-to-run spread: writes 4.2 against 4.4 µs p50, raises 4.8 against 4.8, sweeps 34.6 against 36.9, pressure takes 0.2 against 0.3. No arm of it is judged as a comparison of the code: the state each round leaves the cache in decides what the next pays.

## Effect threads, editor stage

`node scripts/bench-editor.mjs 7` - a 4 MiB frame cut into stripes, each job filling it 10 times (40 MiB written a job), one effect thread against four, the teams started and warmed before the timed rounds, seven rounds alternated. Windows 11 on Apple Silicon (4 cores), Node 26.13.1, 16 GiB. Each cell is the median of the seven, the range of their raw times beside it.

| Threads | Median | Range |
| ---: | ---: | ---: |
| 1 | 14.85 ms | 14.34-17.58 |
| 4 | 5.02 ms | 4.37-6.81 |

It compares the threads' fill, not Cellar: the frame is one shared buffer, each thread writes its stripe in place. The editor test checks every byte, the account, and a seek in the middle of a stripe.


## Bell

A hand-off between threads through the bell against bare `Atomics.wait` and `Atomics.notify` doing the same thing over the same words, 2026-12-12: `node scripts/bench-bell.mjs` - pairs of threads passing a token back and forth (`pingpong`, ns a hand-off), all the threads passing one round (`chain`), one waker ringing a word the others sleep on and the last to wake ringing it back (`fan`, ns a round). Node.js 24.22.3, `os.availableParallelism()` 4, an x86 KVM VM shared with another agent's test runs (load average 1.2 at the start, 2.5 at the end; 4 of 132 rounds started before the cores were 90% idle over 300 ms, after 3 s of waiting), 10 rounds of 150 ms an arm, the arms alternated; the median ns and in brackets the median and quartiles of each round's ratio to bare. A bare wake costs 13 to 16 µs here.

| Threads | Bare chain | Learnt spin | Named spin of 50 µs, 1.4 | Named, learnt under it |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 15131 | 364 (0.03) | 317 (0.02) | 304 (0.02) |
| 4 | 15858 | 406 (0.03) | 394 (0.03) | 563 (0.04) |
| 8 | 15787 | 16277 (1.01, 0.98-1.01) | 18062 (1.07, 1.02-1.17) | 17164 (1.02, 0.98-1.03) |
| 16 | 15151 | 15479 (1.02, 0.99-1.06) | 17500 (1.18, 1.13-1.34) | 16339 (1.08, 1.02-1.11) |

The fan, 8 and 16 threads: bare 73005 and 107625 ns a round; a named spin, 1.4, 1.49 (1.39-1.52) and 2.12 (1.85-2.23) of bare, the process's CPU 326 and 659 µs a round against bare's 110 and 215; learnt under it 1.12 (1.07-1.13) and 1.13 (1.05-1.17), 163 and 269 µs. Pairs, 16 threads: a named spin 1.61 of bare (0.32-1.97), learnt under it 0.13 (0.09-0.61). Below the cores every spin catches the hand-off: 300 to 1200 ns against bare's 15 to 45 µs, 0.02 to 0.04 of it. A spin of none (`spinMs` 0) costs what bare does, 0.98 to 1.05 of it at every count (one run of 12 rounds, 10 of another): the bell's count of sleepers and its looks around the sleep cost nothing measurable beside a wake. Past the cores the learnt spin costs 1.01 to 1.14 of bare and 30 to 40% more CPU, its looks before a sleep a few hundred and one wait in sixteen looking the whole way: before, a fixed spin named by a wait (a doorbell's `wait`, a link's or channel's `spinMs`) looked its whole length at every wait. Now such a spin is the most the side's learning spin looks, and a blocking wait that names none learns the thread's spin. The speed gate's `bell hand-off` workloads pass a token between doorbells of two threads and of twice the cores' threads, a spin learnt and named.

The words' lock under contention (`--modes lock`): every thread takes and gives one lock as fast as it can, a word counted inside, against the same three-state futex lock written by hand, both called as an object's methods. Almost every release that finds the lock in state 2 notifies nobody (95 to 98% in both): its sleeper has stored the 2 and not yet slept, and whatever the sleeper runs between its `xchg 2` and its sleep widens that window - 25 ns of arithmetic put there made the hand-written lock 1.32 and 1.33 times as slow at 2 and 4 threads, put before the `xchg` 0.93 and 1.10. The bell's sleep counted nowhere (the lock's) made its checks and its spin's reading there, 15 ns a sleep against a bare `Atomics.wait` that finds the word moved (47 against 32 ns, one thread); with no look first and no hook to run it now goes straight to the sleep and asks why it cannot wait only where the engine refuses, 4 ns (37 against 33). A take free of contention read the lock's states through the module's exports and made two compares at a release where one does: 20.4 to 21.3 ns against 18.1 to 18.6 by hand (the speed gate's `words lock uncontended`, three runs), now 18.3 to 19.4 (four). Under contention, 30 rounds of 100 ms alternated, load 1.3 at the start and 2.3 at the end, 24 of 93 rounds started under load; ns a take of each thread, and the ratio to the hand-written lock (quartiles):

| Threads | Hand-written | `words.lock` before | `words.lock` now |
| ---: | ---: | ---: | ---: |
| 2 | 206 | 235 (1.20, 1.06-1.31) | 228 (1.12, 1.01-1.26) |
| 4 | 249 | 298 (1.20, 1.13-1.23) | 271 (1.07, 0.99-1.11) |
| 8 | 446 | 525 (1.13, 1.04-1.27) | 483 (1.08, 0.98-1.19) |

A lock that slept with `Atomics.wait` itself, skipping the bell - its thread's hook, its `CannotWait` - measured 1.05, 1.10 and 1.10 in an earlier run (where the lock before was 1.17, 1.20, 1.19): not taken. An earlier measurement of the contended lock (165/43/98 ns against 124/43/40 over three runs) was on a busier machine and 7 rounds of the speed gate.

Did not pay, 2026-12-12: a learnt spin that stops looking at all once its looks fall under a block (256), where it kept a few hundred, and whose waits that look the whole way, where they slept all the same, grow twice as rare, up to one in 256. Past the cores it cost what bare does (fan, 16 threads, 1.03 of bare against 1.12 to 1.20 kept, the process's CPU 250 µs a round against 306); at the cores, under the machine's load, a chain of 4 threads fell into sleeping at every hand-off and stayed there: 14.6 µs a hand-off (2.9-15.9) against 2.0 (0.6-4.7) kept, 24 rounds alternated, load about 2; the rarer whole spins alone (keeping the few hundred), 7.3 µs (2.8-12.2). The whole spin one wait in sixteen is what brings a side out of sleeping once its waits are short again. Not taken. Worth trying again with a signal of a missed core that is not a long wait - a wait that also measures how long its spin took.

A long look when the cores are full, 2026-12-22: Chromium 158 on four cores, a model of a host's executors over the real doorbell - one thread hands slices to three others, which call back into it as they run, with busy threads beside. The host names a look of 1 ms (`spinMs`) where it takes a core to be free, by a count that misses the busy threads, and 0.05 otherwise; a look was 8.1 ns, so 0.81 ms and 41 µs. Slices a second, medians: with four threads always busy 480 (quartiles 452-483) named so, 565 (551-582) with 0.05 always, 12 rounds; with one busy thread 799 and 793, 3 rounds; with three partly busy 604 and 577, 7 rounds, and 533 and 562 in 3 others. A spin at its whole looks jumped then to the new whole as a longer one was named: without the jump 524 (498-527) in the full case, taken. Notifies that woke nobody: 1.7% of 6,869 in a host's own tests on Node, 3 to 9% in the model, 1 µs each against 27 for one that wakes; left as they are.

Not tried, for a host with no true count of its busy threads: the spin measures itself. The one wait in sixteen that looks the whole way reads the clock before and after its looks; a spin that took twice what its looks take on a free core was put off it, so none is to spare, whoever took it - another program's thread too - and the long look is dropped until a later whole one runs true. The time a look takes must be learnt first, as it differs between processors, and the clock read makes garbage, which one wait in sixteen bounds.

## Link

Calls of a few numbers, and calls in place in bursts, between two sides of a link, 2026-12-12, Node.js 24.22.3, four-core x86 VM shared with two other builds (load 3 to 9). Each arm runs in its own process, alternating with the reference (dev a72be3d), five rounds; each round's number is the median of 7 timed passes of 200,000 calls. Both sides are in one thread, so each number is the CPU cost of a call and its answer: two threads would only add the machine's own handoff. The cross-thread workloads (`link ask 3 numbers`, `link ask 3 numbers, record`, `link askBytes 12 B`, `link answers burst 8` in `scripts/bench-workloads.mjs`, a worker serving) moved by 2x between rounds under that load, so they are not reported here: they wait for a quiet machine.

| Three numbers asked, their sum answered | This tree, median (range) | a72be3d, median (range) |
| --- | ---: | ---: |
| [Method](../docs/link.md#methods-of-a-fixed-schema) asked in place (slots of 8 words) | 0.69 µs (0.68-0.73) | 1.45 µs (1.39-2.26), a value call |
| Method sent as a record of its bytes (slots of 4 words, too small) | 1.23 µs (1.15-1.76) | 1.35 µs (1.32-1.66), a value call |
| Eight `callBytes` out at once, answered in one pass (a call, of 8; and of 32 with 32 slots) | 0.25 µs (0.25-0.26); 0.26 (0.25-0.26) | 0.29 µs (0.28-0.30); 0.30 (0.29-0.30), published one by one |
| `askBytes` of 12 bytes, a words handler (unchanged path) | 0.48 µs (0.47-0.75) | 0.47 µs (0.43-0.73) |

An ask in place of a method costs 1.4 times the bare `askBytes` round trip: the extra is the name and argument checks, the method's handler called with a list of its arguments, and the count of records sent before it, which keeps it in order with value calls. As a record, only the encoding and decoding of the values is saved. The ring's and the link's own machinery is kept, so that path is 9% cheaper, not twice.

A link's words of calls in place on the lines of who writes them, 2026-12-12: the head (written once), each side's counts and slots from a line of their own (a call of 4 words and its answer on the one line), and each side's own line - who holds it and whether it is inside a call (`openEnd`), the records it took - where every word had lain packed, the two sides' busy words in the line of the first side's calls. `askBytes` of 12 bytes from one worker to another serving it, the same two workers through each tree in turn, the order alternated, a round once the cores were 90% idle over 300 ms, 100,000 calls a round after 25,000; four cores, load 0.9-1.6, Node 24.22.3, 60 rounds. Sides opened with an identity: 1.39 µs against 1.77 (1.75 for 1.4.2, 3ceeff2), the ratio to the tree before it by round 0.821 (quartiles 0.785-0.851). Opened with none: 1.21 against 1.22 µs, ratio 1.007 (0.971-1.028), level; one thread 0.45 µs either way.

A blocking `ask` settled with no closure, 2026-12-12: its call's answer is written into the call's own entry by two functions of the module (`askAnswered`, `askFailed`, called as its methods), where each ask made an object for the answer, two closures over it and their context, and the entry beside them. A value ask echoed by a worker, 200 000 asks after 20 000 to warm up, the minor collections of the asking thread (a `PerformanceObserver` of `gc`): 13, 13, 14, 13 against 23, 23, 23, 23 before (dcebbdc) and 23, 22, 23, 23 on dev, four runs alternated. Its time stayed inside the noise of a machine shared with other builds (load 3.3 to 4.4): 1.73 to 2.64 µs an ask against 1.78 to 8.31 before; `link ask round trip` and `link ask 3 numbers, record` of the speed gate, eight runs alternated against dev, 5.04 and 4.69 µs against 3.06 and 5.71 (medians; every run's range 2.5 to 12.8 µs both ways), not readable at that load. Taken for the garbage it no longer makes.

Not attributed, 2026-12-12: `askBytes` across threads, sides opened with no identity, about 3% slower than 1.4.2 (3ceeff2). In the run above dev's ratio to 1.4.2 was 1.028 (quartiles 0.990-1.124, 60 rounds), and 1.052 (1.004-1.128) in 40 rounds at load 2.3 beside another build; with an identity 0.995 (0.957-1.059). What a call passes between the threads that 1.4.2's did not was measured: one more word written by the asker in the slot (the method's number), read by the server on the line it reads anyway; and the slot's words lying across two lines, written by both sides - laying each side's calls on one line (above) moved the ratio by 1.007 (0.971-1.028). Tried before and inside the noise too: the serve's learnt spin, its sleep wrapper, the batch pass. One thread is level (1.005). A round's own spread (0.6 to 1.9 µs, where the two threads landed) is larger than the gap; worth measuring again on a machine with pinned cores.

A serving side's look for the next call after one it handled, learnt (as a blocking wait's is) where it was a fixed 50 µs: a worker asked from another one call at a time, a gap of busy waiting between calls, 3000 calls after 500 to warm up, four runs alternated with the reference, medians of the four, the serving worker's CPU from `worker.cpuUsage()` (each run's own spread wide under the other builds' load).

| Gap between calls | Serving CPU a call, this tree | a72be3d | Median answer, this tree | a72be3d |
| ---: | ---: | ---: | ---: | ---: |
| 5 µs | 9.7 µs | 13.2 | 2.8 µs | 4.7 |
| 20 µs | 26.8 µs | 28.9 | 3.5 µs | 3.9 |
| 50 µs | 27.9 µs | 53.7 | 25.7 µs | 28.4 |
| 200 µs | 38.1 µs | 68.2 | 25.8 µs | 31.7 |
| 1000 µs | 85.9 µs | 107.8 | 67.8 µs | 62.8 |

Where a side lends private bytes rather than copy them (`lendFrom`, 1 KiB by default): a call of a thread's own bytes and its answer, one thread, lent (`lendFrom: 1`) against copied (`Infinity`), three runs, medians of 7 passes of 40,000 calls. 128 B: 2.65 to 3.01 µs lent, 2.36 to 3.50 copied; 512 B: 2.50 to 2.68 against 2.55 to 3.00; 1 KiB: 2.79 to 3.11 against 1.97 to 4.15; 2 KiB: 2.55 to 2.84 against 5.45 to 5.84. Copying lost from 2 KiB on; at 1 KiB and below the two arms overlap under the machine's load, so the default stays 1 KiB until a quiet machine says otherwise.

A burst of calls told (`tellEach`): 32 calls of two numbers told to a worker that sums them, a round trip after every 64 bursts, on a quiet machine (load 0.4-0.6), five runs alternated with the tree before it (74304d1), medians of 5 passes of 2,000 bursts (`link tell burst 32`). Told each in one record: 158 ns a call (131-187); told one by one: 725 ns (480-991). One call told and handled, unchanged: 1.12 µs (1.10-1.15) against 1.15 µs (1.12-1.78) (`link tell 64 B`). Where the time of the one by one went, one thread, 32 a burst: the value's encode and decode about a third, a record's head and the link's send about a fifth, the ring's commit, wake and release about a fifth; told each, 107 ns a call against 400 one thread, a method of a fixed schema 98 against 345.

Not reproduced, 2026-12-12: a method of a fixed schema asked slower in d5a2b73 than in 6def7c9, as an external audit saw on ARM64 (1906-3640 ns against 1415-1527). Node.js 24, a four-core x86 VM shared with another build (load 1 to 3), each arm its own process, rounds alternated after the cores were idle 70-85% over 300 ms, the median of 7 passes of 50,000 asks a round. One thread, the other side served by the asking thread's hook, 10 rounds: in place (slots of 8 words) 643 ns (quartiles 633-675) against 675 (649-693); as a record (slots of 4 words) 1138 (1135-1152) against 1149 (1141-1178). Across threads the values fall in two clusters, about 950 and about 1500 ns, by where the two threads land on the cores, so their quartiles do not separate: in 20 rounds 1631 ns (1418-1673) against 1490 (1262-1557), and in 12 rounds over the merges between the two (f2b6088, 3760f3b, 39d178b, 9d13504, 4e333a2) d5a2b73 1039 (976-1398) against 1374 (1156-1555), every merge inside the same spread. No regression on x86; ARM64 not checked. Worth measuring again on an ARM64 machine with its cores pinned.

Did not pay, 2026-12-12: a burst's calls of a method of a fixed schema read flat into one list a burst, each call's arguments copied into one list its schema keeps as it runs (a handler is handed them spread, so the list is free once it is called), and a call in place read into that list too, where each call made a list of its own. A burst of 32 calls of two numbers told and pumped in one thread, 12 rounds alternated: 62.2 ns a call (60.8-63.0) against 62.8 (61.6-63.6); a fixed ask in place in one thread 641 against 648 ns. Inside the noise; not taken. Worth trying again where a profile shows a burst's argument lists in the garbage collector's time.

## Frames

A map of 16 frames mapped already (`frames map 16 frames mapped` in `scripts/bench-workloads.mjs`: each frame looked at, none given a page), 2026-12-12, Node.js 24.22.3, four-core x86 VM, against 1.4.2 (3ceeff2).

Found, 2026-12-13: the step was the inlining budget, not the check's own cost. Every call that would map, back or move frames checks its opening is live and the space is not ending (`live()` in `rangeOf`, new in 2.0); with it, the optimized `map` no longer had room to inline its walk. The walk asked each frame mapped already for its state twice - `toPlace` read it through `backable`, then, for a frame not backable, again to see it `FREE` - so its inlined bytecode was twice its size, and `mapRange` stayed a call of its own (`--trace-turbo-inlining`: on 1.4.2 it was refused for its size, reason 5; on 2.0 considered and left out once `rangeOf`, `live` and `check` took the budget). `toPlace` reads the state once now (`backableIn` the test on a state read): the whole walk - `mapRange`, `toPlace`, `stateOf`, `get`, `fw` - inlines into the call, and each frame costs one load where it cost two.

| Arm (a process a run, 10 rounds each, alternated: medians) | ns a map |
| --- | --- |
| 1.4.2 (3ceeff2) | 254.5 (253-257) |
| 2.0 before (62ea245) | 284.1 (275-455), +10.3% over 1.4.2 in the speed gate |
| One read a frame | 156.4 (154-170): -38.6% against 1.4.2, -43.3% against 62ea245 |
| One read a frame, `live()` taken out (scratch) | -1.8% against the line above: the check now costs about 3 ns |

Before, with `live()` taken out of `rangeOf` in a scratch copy, this tree was +5.4% over 1.4.2 against +10.7% with it (9 runs each), and nothing else in the walk differed from 1.4.2; what was tried then and did not pay: the closure the map's lock took each frame (removed, -11.5%, kept), splitting the placing of a run out of `mapRange` (-1.7% and +0.4%), `mapRange(first, end, true)` passed whole (-0.5%). The step is in the history at b1fb899 (a map rolled back on a throw).

## Spans: small values packed

`scripts/bench-workloads.mjs`'s `spans place and give 20 B`, `200 B` and `1 KiB`, 2026-12-16: one thread holds 256 values in spans of 4 MiB and, 200 000 times, gives one back and places another of the same length (median of 5 passes). Both arms, this tree and `dev` 3cd58ed (each value a span of a grain at least), run as five pairs alternated, Node.js 26.15.0, Apple M1, the machine shared with other jobs (load 3.5 to 3.9). Median ns of the five and the range: 20 bytes, packed 131 (131-138), a grain's span 171 (167-172); 200 bytes 224 (223-233) and 240 (238-252); 1 KiB, a span in both, 262 (258-274) and 283 (280-291).

Measured again after the repair of slabs (a thread that ended mid-change, its lists made again from the slabs' bits) and a packed slot zeroed by words, 2026-12-16, Node.js 26.15.0, Apple M1, the machine shared with other agents' jobs (load 2.4 to 3.0), this tree against 3cd58ed, six pairs alternated, each the median of five passes (ns, the six medians' range): `spans place and give 20 B` 116 (113-118) against 168 (164-172); `200 B` 214 (211-215) against 246 (242-250); `1 KiB` 270 (263-273) against 291 (289-295); `spans place and give 20 B, alone` (one value placed and given with nothing else held, after the others in the same process) 420 (417-430) against 463 (453-559). Run alone in a process of its own (the workload named on the command line, six pairs), the alone case is the slower: 277 (275-279) against 245 (229-245). A span of a grain placed and given alone costs the same in both (235 against 236, a script of four pairs not in the tree), so the difference is the slab's own work. A value with no other of its class held makes its slab and gives it back each time: a grain from the buddy, its head, its list, then all of it undone. Keeping a thread's last empty slab of a class would take that away at the price of a grain a class held while none is used; owner's decision 2026-12-16: no empty slab kept per thread.

## Table

A wide add (`table add wide` in `scripts/bench-workloads.mjs`: one writer adding 3 and -3 by turns to a column that does not count), 2026-12-13, Node.js 24.22.3, a four-core x86 VM shared with other agents' test runs (load 1.4 to 6.5), against 1.4.2 (3ceeff2). The speed gate found it +9.3%. Of 3ceeff2..dev only 47138d6 moves it: the add reads its cell's two words as a number, checks the sum in numbers and stores `BigInt(was + by)` - one BigInt an add (24 bytes, against 1.4.2's three: 64), but made from a double, which the engine converts by a call of its own. 1.4.2's `cells[cell] + BigInt(by)` it adds as 64-bit integers. Which costs less depends on the young generation, not the code: a run of 9 rounds of a million adds, a process a run, 5 runs each (median ns of each run):

| Young generation | 1.4.2 | this tree | the sum as 1.4.2 made it, the check in numbers |
| --- | --- | --- | --- |
| as the engine sizes it (as in the gate) | 16.6-20.2 | 22.4-26.5 | 13.4-20.4 |
| 1 MiB (`--max-semi-space-size=1`) | 18.3-22.9 | 22.6-26.4 | 14.1-20.2 |
| 16 MiB (`--max-semi-space-size=16`) | 30.6-36.4 | 22.3-27.2 | 31.1-39.7 |

Small, an allocation costs next to nothing and the 64-bit add wins - the gate's short processes measure that; grown, the bytes an add allocates decide, and the one BigInt wins. 47138d6's own A/B (-28.5%) ran both trees in one process, the regime of the last row. Did not pay, 2026-12-13: the sum made as `cells[cell] + BigInt(by)` with the check kept in numbers (40 bytes an add), medians 16.6 and 15.6 against 24.4 and 22.8 with the young generation small (-32%), 39.5 against 22.9 with it grown (+72%); not taken, the tree stays one BigInt an add. A BigInt staged in a scratch `BigInt64Array` from the sum's two words (18 ns, 40 bytes), `Atomics.add` of `BigInt(by)` (64 bytes), and `BigInt.asIntN(64, ...)` around the sum (no change) did not pay either. Worth trying again when the engine makes a BigInt of a safe integer without its call, or stores one with `Atomics.store` without making it: an add then makes nothing.
