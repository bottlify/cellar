# Cellar's accounts in WASM: an estimate

No code was moved. Numbers: `node call.mjs <tree>`, one run each, 30.12.2026, a container's CPU,
WebKitGTK 2.52.6. A hand-made module, not what Rust would emit.

| ns | node js / wasm | WebKitGTK js / wasm | Chromium js / wasm |
| --- | --- | --- | --- |
| an empty call | 1.8 / 1.8 | 0.6 / 2.3 | 1.4 / 1.8 |
| a lock taken and let go | 30 / 18 | 15 / 17 | 33 / 19 |
| 16 words summed | 21 / 11 | 10 / 12 | 19 / 12 |
| 256 words summed | 290 / 138 | 148 / 157 | 217 / 133 |
| 4096 words summed | 4550 / 2088 | 2297 / 2154 | 3400 / 2149 |
| 256 atomic adds | 3474 / 2026 | 1859 / 1831 | 3900 / 1980 |

A call costs about 2 ns, so its price rules nothing out where a call does a whole operation: a frame
faulted in its page takes 100 to 130 ns today, 16 frames mapped 360. In V8 loops over the accounts
would be 1.5 to 2 times faster. In WebKit they would not.

## What it would and would not cure

- Garbage: an exchange of a page leaves 1.2 KB in WebKit, a take 34 B. Both could go. They are 1 to 2 %
  of the bytes exchanged, not what makes a tab grow.
- The tab's growth: a thread that holds the memory by an instance alone is counted 858 MiB, one with
  the `Memory` and a view 1716. Half, and only where a thread keeps no view.
- Corruption: the four faults found this week (a serving end writing after its channel was given
  back, spans read by an old layout, a worker writing after `terminate()`, the window's race) are of
  lifetimes and order between threads. The same algorithm in Rust would have had them. Types could
  make the first two harder to write inside one module, not across threads.
- A risk that is new: an endless loop of wasm was not stopped by `terminate()` in WebKitGTK. A lock
  spun on in wasm needs a bound and a word that says stop.

## In and out

In: the buddy lists, the pages' words, the frames' words and table, their locks up to the moment a
thread must sleep; then the cache's index; the link's rings last or never, as they are short calls
already.
Out: sleep and wake (a wait serves other channels in JS while it sleeps), OPFS, workers, promises, the
hosts' callbacks (`evict`, `fill`, `restore`).
The border: a call answers a number (done, refused, must wait on word N, must write frame F). It never
sleeps and never calls out. `frames.js` calls hosts from inside its steps today, so those steps are to
be cut in two first. That is the larger part of the work.

## Steps

1. The buddy lists and the pages' take and give (`buddy.js` 910 lines, `pages.js` 5222), same layout
   in memory, so JS and wasm openings work beside each other and the tests run over both.
2. A fuzz of the two against each other, thread by thread, and the bench gate's pairs. Stop here if
   WebKit is slower by more than the gate's bound.
3. `frames.js` (8393) cut into steps that call nobody, still in JS.
4. Those steps moved.
5. The cache's index (`keeper.js` 8928), if 1 to 4 paid.

Recommended: 1 to 3, judged by faults found and by Safari's numbers. Step 3 is of use with no wasm at
all. Speed in Safari is no reason to do it.
