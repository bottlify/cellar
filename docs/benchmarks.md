# Benchmarks

[Home](../README.md) · [Runnable examples](../examples/README.md)

These are measurements of specific workloads on the project's x86 test environment. They are not universal performance guarantees or independent verification. The original round-trip and memory charts were measured on Cellar 0.5.9; batch measurements were revised in 0.6.1. Keep the environment, library version and metric with each future result.

## RPC and memory

![Round trip](latency.svg)

![Memory](memory.svg)

`node examples/memory.mjs` - each arm in a separate process, Node.js 22, four-core x86 VM, three runs, medians (Cellar 0.5.9).

| Work | postMessage | Channel |
| --- | ---: | ---: |
| Small call (100,000) | 38 µs | 2.2 µs |
| GC, caller / worker | 80 / 34 | 8 / 0 |
| Peak RSS | 88 MiB | 80 MiB |
| Sum 8 MiB of samples (200 calls) | 5.8 ms | 1.3 ms |
| Worker GC | 50 | 0 |
| Worker buffer bytes, sampled peak | 32 MiB | 0 MiB |
| Peak RSS | 133 MiB | 77 MiB |

The small-call caller's eight collections include process startup. The large-data postMessage arm clones a regular typed array; the Channel arm shares the samples and sends their range. This compares two data-sharing strategies, not the intrinsic transport costs of two identical shared-memory protocols. `examples/call-a-worker.mjs` also demonstrates blocking and asynchronous calls.

## Events

`node examples/ring.mjs` - 20,000 events sent to a worker doing 2,000 computation steps, then 2,000 idle round trips. Node.js 22, four-core x86 VM, three runs, medians (Cellar 0.5.9).

| Work | postMessage | Ring |
| --- | ---: | ---: |
| Busy worker step | 190 µs | 164 µs |
| Idle event round trip | 38 µs | 1.5 µs |

## Batches, including transferable buffers

`node examples/batches.mjs` - same work to build and read each batch. The post arm transfers a buffer and receives it back; Ring write copies from a local buffer; Ring reserve builds directly in shared memory. A GiB per run, at most a million batches, five alternating runs per arm, medians, four-core x86 VM (load about 3.5).

Wall time per batch (µs). Each cell is **Node 26 / Node 22**:

| Size | postMessage transfer | Ring write | Ring reserve |
| --- | ---: | ---: | ---: |
| 64 B | 3.6 / 3.8 | 0.35 / 0.33 | 0.35 / 0.34 |
| 8 KiB | 10.5 / 8.2 | 4.5 / 4.4 | 4.0 / 3.1 |
| 64 KiB | 86 / 40 | 26 / 30 | 20 / 19 |
| 256 KiB | 312 / 128 | 95 / 147 | 69 / 70 |

Combined sender and receiver CPU time per batch (µs), including CPU spent spinning:

| Size | postMessage transfer | Ring write | Ring reserve |
| --- | ---: | ---: | ---: |
| 64 B | 6.1 / 6.7 | 0.57 / 0.59 | 0.62 / 0.59 |
| 8 KiB | 16.4 / 14.4 | 8.6 / 8.2 | 7.3 / 5.4 |
| 64 KiB | 111 / 62 | 44 / 56 | 36 / 34 |
| 256 KiB | 387 / 203 | 168 / 201 | 124 / 128 |

Transferring a buffer avoids a payload copy. Ring write does copy, and on Node 22 its 256 KiB wall time is slower than transfer in this measurement. Ring reserve avoids the intermediate copy. Under four additional busy threads on the same four cores, adaptive spin reduced combined CPU time for a 64 KiB in-place batch from 43 to 34 µs.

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

Not taken, 2026-11-25: each side's counts on a cache line of its own (128 bytes) against all of them on one. 20 M records of 8 bytes streamed through a 64 KiB ring, writer worker and reader both busy, Node.js 22.22, a four-core x86 VM, 8 runs an arm alternated: 3.00 M records a second with the lines apart (2.68-3.09), 3.01 M without (2.79-3.84); a round trip and a call (`examples/ring.mjs`, `call-a-worker.mjs`) within noise as well. Cellar keeps one line. Worth measuring again on arm64, where an Apple M's lines are 128 bytes and false sharing may cost more.

Not taken, 2026-11-26: the writer waiting on `READ` with `ROOM` as its bell, so the reader moves `ROOM` only while the writer sleeps, instead of an `Atomics.add` of `ROOM` at every release. Node.js 22, a four-core x86 VM at load about 2.3, writer and reader on two threads, 10 runs a mode alternated, median ns a record: 8-byte records 381.2 (274-447) against 344.4 (285-404) for the add; 256-byte records 481.8 against 503.8; one thread 187 against 171. Inside the spread both ways. Worth measuring again when the ring's own cost shows in a profile of a run (a record's `Atomics` calls are about 30 ns of it), on arm64 where an atomic add costs more.

## Journal

The Journal copy implementation changed in 0.12.2. Use the matching revision when comparing measurements. In the Bottlify log workload reported in `6f605da`, Node.js 22 on an x86 VM, one million records per run, medians of 11, three processes per arm, writing cost 118-122 ns and reading 182-189 ns per record. The prior per-word atomic copy implementation measured 278-313 ns and 307-325 ns respectively. See the [memory-ordering contract](journal.md#memory-ordering).

Do not mix these measurements with earlier record-size microbenchmarks: the workloads differ.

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

`node --expose-gc --max-semi-space-size=128 scripts/bench-remote.mjs 9 3000` - a reserve of 256 bytes, 3,000 a round, nine rounds after a warm-up, the keeper on the main thread serving on its event loop and the reader's calls from a worker. Node.js 22.23.5, four-core x86 VM (Xeon 2.1 GHz), other jobs running (load 3.7). Three processes; each cell lists their medians, µs a reserve. Bytes are the heap's growth over a round, a reserve, on each thread. The JSON arm is the protocol it replaced (each request `JSON.stringify`, the answer `JSON.parse`d, over the same channel), run beside it in the same minutes from a script outside the repository.

| Work | µs a reserve, per process | Bytes, worker / keeper's thread |
| --- | ---: | ---: |
| `keeper.reserve` on its own thread | 0.32, 0.70, 0.51 | - / 201-273 |
| Over a channel, blocking | 2.56, 1.83, 1.77 | 73 / 478-482 |
| Over a link's calls in place, blocking | 2.02, 1.82, 2.00 | 89-257 / 504-505 |
| Over a channel, each `reserveLater` awaited | 22.0, 20.5, 20.6 | 188-206 / 435-506 |
| JSON over a channel, blocking | 26.3, 27.1, 27.2 | 50 / 557-699 |
| JSON over a channel, each call awaited | 52.0, 52.6, 53.8 | - / 565-764 |

Under a load of 8-9 on the same machine the blocking medians spread to 6-17 µs, their best rounds staying near 2. What a reserve allocates on the keeper's thread is its `Place` and options (as on its own thread), the name read into a string and the event loop's own; the worker's is the `Place` the reader is handed. An awaited call costs two turns of the event loops. Heap growth is not a sampling profile: the JSON arm's 50 bytes on the worker is lower than its strings should make, and not explained. Measured before a reservation became words (`reserveFlags`, the asker's place); not measured again since.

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

