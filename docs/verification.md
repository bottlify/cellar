# Verification

[Home](../README.md) · [API](api.md) · [Benchmarks](benchmarks.md) · [Lifecycle](lifecycle.md)

The gates this tree runs, what each answers, and what it does not. A command is run before a push; the speed gate is not run on CI's shared runners.

| Gate | Command | What it answers | When |
| --- | --- | --- | --- |
| Types | `npm run typecheck` | the public and internal declarations agree with the code | every change |
| Unit | `npm test` | each primitive's protocol and contracts on one thread, a `*.test.js` beside each module: the memory, pages, frames, identities, quiet, the account, the cache, its disk and its readers, every primitive, the codec and text, and what each path makes on the heap | every change |
| Memory | `npm run test:memory` | the unit and integration suites again over a host's memory (`CELLAR_MEMORY=host`): every place read from the memory, none assumed from where the arena puts things | every change |
| Integration | `npm run test:integration` | two or more threads: ordering, concurrency, workers over channels and links, the remote keeper | every change |
| Ordering mutants | `npm run test:ordering` | every mutant proved to apply; the journal's ordering gate kills each mutant by torn records where the case's matched control tears, says "not measured" where it does not, and fails the run on any other failure under a mutant; a machine that does not move them reports so for the journal's cases. The wide frame table's mutant (its high half stored before `FRAME_CHECK`) and the ring of many writers' two (a guest publishing a record's length before its body, a reader leaving the bytes it consumed) tear by interleaving alone and are raced on every machine | changes to the journal, ring, frame table or shared words |
| Browser | `npm run test:browser` | the engine's own answers: shared-memory ordering (the journals and a lending), OPFS synchronous handles, the frames over a keeper on OPFS (a space eight times its RAM written, put out, read back whole beside a second reader that is terminated and said gone), a 12 GiB space over 16 hot pages of a memory32 with its page file on OPFS (frames across 4 and 8 GiB put out and read back whole, a view across 4 GiB, its state pages given back as the space ends), frames backed by a file on OPFS (filled from it through a synchronous handle, the clean ones let go of with no write and filled again the same, the one written put out to the page file and read back), a link between the page (or a worker) and a worker - value calls both ways by name, past the room tried and in parts, a word call, each checked by value, and the worker terminated mid-call, its call failed as closed and the worker said gone - a `VideoFrame` copy up to 4K into a keeper's reservation in a shared segment, and what the host answers for one of its own, the host's codecs and GPU | changes to shared memory or a host call; needs Chrome and cross-origin isolation |
| Speed | `npm run test:bench` | no workload is slower than `bench/reference.json` beyond the gate's threshold, judged by interleaved rounds; a workload the machine moves too much is `not judged`, which is not a pass | before a push, on the machine the change was made on |
| Package | `npm run test:package` | the packed tarball's two entries import, answer and typecheck without `skipLibCheck` | changes to exports, types or the build |
| Text | `npm run test:text` | every tracked text file is UTF-8 without a byte-order mark, and holds no UTF-8 read as Windows-1252 and written again (a middle dot come back as two characters) | every change: an editor or shell writing another encoding |
| Editor benchmark | `npm run bench:editor` | one effect thread against four over the same stripes; a record, not a gate | performance work |
| Keeper benchmark | `npm run bench:latency -- --against <root> --runs 7` | keeper pressure, time to success, bytes, maintenance and disk pressure; a record, not a gate | performance work |

A single test takes at most 30 s on an ordinary machine, over a host's memory too (`npm run test:memory`); every test's timeout is its own, 40 s unless it says another: every suite takes `test` from `src/test.fixture.js`, which gives each test one, and lint refuses `node:test`'s own. No runner flag sets it, since a runner's `--test-timeout` caps each file's tests added up too and failed a file on a slow machine with none of its tests slow. A contract that needs more is split into tests that each prove one part of it, never cut to fit: the concurrency gate is four (reads while bodies cool, reads kept hot, and the names packed under each), each lending side's stop points one test a case. The ordering races and the mutants keep their own budget in `scripts/`, outside `node:test`; the ordering itest's timeout follows its race.

`not judged` is not a pass: it says the machine's own spread is wider than the change the gate could see. The speed gate exits zero with an unjudged workload, and the record must name it. The reference commit moves only when a commit makes a check slower on purpose, its reason written in `bench/reference.json`.

The browser gate needs a Chrome and cross-origin isolation. It serves `src/` itself, opens the page over the DevTools protocol and runs each host case on the page's own thread and in a worker; no driver or package is needed. Each step says how long it took, every wait is bounded (a DevTools call 120 s, then it fails by name), and Chrome is ended with its helpers as one process group before its profile is removed. `CHROME` names the browser where the usual places do not; the usual places include Windows.

The two benchmarks print their raw rounds as JSON: each round's p50, the median and range of the rounds, the pooled p95/p99/max, the bytes scanned, moved and freed, and the counts. A performance commit carries the conditions (machine, Node, Chrome, OS, CPU, load), the medians and ranges, and the negative results.

## What a gate does not answer

- A unit test says a contract holds on one thread; it does not say a second thread's plain accesses arrive in order. The ordering mutants and the browser gate are for that.
- The speed gate compares this machine with a fixed reference; it is not a portable number. A workload the machine moved is named, not passed.
- The package gate imports the tarball; it does not run the editor or a browser. The browser gate and the editor test are separate.
- The editor is another project's; Cellar verifies the primitives and the platform call, not a codec or a frame pipeline.
