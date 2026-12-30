# What a page swapped costs, and what shared memory does to WebKit's collector

Measured 30.12.2026 in WebKitGTK 2.52.6 in a container, not in Safari. Each script takes a tree of
Cellar: `node hold.mjs <tree> [MiB] [part of a row's name]`. Hunting tools, not a gate.

## The tab grows by twice the shared memory before WebKit collects

`hold.mjs`: 858 MiB of shared memory held one way or another by a worker, and 30 million small
objects made, a thousand alive at a time.

| held by the thread | the process grew by | bytes allowed before a collection | collections |
| --- | --- | --- | --- |
| nothing | 17 MiB | 4 MiB | 609 |
| the `WebAssembly.Memory` alone | 891 MiB | 858 MiB | 6 |
| a view alone, its `Memory` let go | 888 MiB | 858 MiB | 5 |
| an instance over it, no buffer | 889 MiB | 858 MiB | 5 |
| a `SharedArrayBuffer` | 888 MiB | 858 MiB | 7 |
| the `Memory` and a view | 1770 MiB | 1716 MiB | 5 |
| the `Memory` and a growable buffer | 1768 MiB | 1716 MiB | 3 |

Each object over the memory is counted as the whole of it, so a heap of a few MiB passes for
gigabytes. By size (`garbage.mjs`, the `Memory` and a view, two runs where two are given): 64 MiB,
141; 256 MiB, 536 and 543; 858 MiB, 1772 and 1792. A Mac read 1767 MiB at 858. A heap is a thread's
own, and each grows so (`threads.mjs`, two runs each): one worker that holds the `Memory` 891 and 899
MiB, two 1786 and 1775, three 2684 and 2658; three of which one holds it, 923 and 919.

`instances.mjs`, three runs each: an instance, two and twenty of different modules in one thread grew
it by 887 to 890 MiB with their `Memory` let go, 887 to 908 with it held. So the weight is one
memory's length for the `Memory` whatever number of instances hold it, and one more for
`memory.buffer` once it was read.

`ask.mjs` shows that the wait for a collection is the cause; it is no remedy to use. The same, and an empty `ArrayBuffer` as long as twice the memory made and let go of each
million objects, its pages never touched.

| shared memory | not asked | asked |
| --- | --- | --- |
| 256 MiB | 554 MiB | 320 MiB |
| 858 MiB | 1782 MiB | 256, 477, 402 and 282 MiB |
| 1024 MiB | 2112 MiB | 358 MiB |

It took 0.08 ms at the longest; the collector's longest pause was 13 ms, 9.5 without it.

## A page of 64 KiB put out and faulted back

`exchange.mjs`, the page file over a disk in memory. OPFS is not in it: its synchronous handles are
not there in WebKitGTK.

| | useful bytes | garbage, node | garbage, WebKit |
| --- | --- | --- | --- |
| a page taken and given | 0 | 40 B | 34 B |
| a frame faulted, in its page | 0 | 0 | 5 B (an empty loop: 6 B) |
| 64 KiB copied over a new view | 65536 | 104 B | 120 B |
| a frame put out and faulted back | 131072 | 2084 B | 1228 B |

WebKit's are the sums its log says at each collection, what came after the last one left out.
Standing: 11.4 bytes a page of the account, and 3.7 and the table's 4 a frame.

## How long a worker writes after `terminate()` has answered

`term.mjs`; `term2.mjs` waits for a lock the worker holds, and saw no write after it.

`wasmend.mjs`: one in an endless loop of wasm was not stopped at all in WebKitGTK, 15 s after, and
held its lock meanwhile.

## The engine itself: a page that holds none of the run's memory

`iso.mjs <core tree> plain|iso`: core's dev 40c32866c9 with c19a462a6 on it, a program that wrote
400 MiB and sleeps, a stand-in for the GPU; the page makes 30 million small objects of its own.

| | the process grew by |
| --- | --- |
| `isolatePage: false` | 913 and 914 MiB |
| `isolatePage: true` | 34 and 35 MiB |

`held.mjs`: what each thread of that run held after a collection, in Chromium (WebKit has no way to
ask). One run each. No executor and no sound output stood in it.

| thread | `Memory` | buffers, plain | buffers, `isolatePage` | by |
| --- | --- | --- | --- | --- |
| page | 1, then 0 | 2 | 0 | its link, the journal's places |
| journal's keeper (`log.worker.js`) | 1 | 1 | 1 | its link or the journal's places |
| engine | 1 | 9 | 6 | doorbells, journal, dictionary, tables; `cork-host.js` `reaching`; frames' `isBufferOf` and `topOver` |
| graphics | 1, then 0 | 1 | 0 | `openMemory` |
| translator | 2 | 2 | 2 | `receivePort`'s `openWords`; `batchWords` of a second `Memory` that came with the port |

The graphics worker's 0 is not explained by the change and may be of the moment it was asked at.
