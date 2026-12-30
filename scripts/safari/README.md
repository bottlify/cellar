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
own: whether several threads each grow so was not measured.

`ask.mjs`: the same, and an empty `ArrayBuffer` as long as twice the memory made and let go of each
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
