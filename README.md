# Cellar (`@bottlify/cellar`)

**Many threads. One memory.**

Cellar is a lightweight shared-memory library for multithreaded JavaScript. Threads share data, call each other, stream records and wait on each other without going through the event loop for every exchange.

Built for [Bottlify](https://github.com/bottlify/bottlify), and useful wherever JavaScript workers share data and do work together. Browser-first, with Node.js support. No runtime dependencies. MPL-2.0.

| Primitive | What it does |
| --- | --- |
| [Memory](docs/memory.md) | The run's one shared memory as one object: `createMemory({ memory: { hot, limit, reserve } })` makes it and lays out Cellar's head, `openMemory` hands it to every thread; `hot` up to what the engine makes (Cellar's words reach 2 TiB), `limit` the commit limit up to `hot + min(2 * hot, half the disk's room)`, `reserve` address room for ranges charged as they are reached, frame spaces up to 64 GiB. |
| [Cache](docs/cache.md) | Shared bodies by name in one `WebAssembly.Memory`, read in place, one memory budget, optional disk storage. |
| [Account](docs/account.md) | One budget for every byte: the cache's segments and the memory it does not place (a WebAssembly memory, compiled code), by kind and by holder; a take that does not fit has cold bodies go first. |
| [Pages](docs/cache.md#pages-of-one-memory) | A shared memory's 64 KiB pages handed out to every thread from one account kept in that memory; a keeper can take its memory from the same pages. |
| [Frames](docs/frames.md) | A virtual space whose addresses stay put over one memory: a frame table, frames trimmed to learn use, cold ones in the cache's page file and read back on the access that needs them; contents that may go with no write (`discard`, `offer`), and frames backed by a file, read on first touch (or answered `later` while its bytes are on their way) and the program's own once it makes them writable (`own`); resident pages shared between spaces (`share`), each space's view repaired when the thread that made it dies. |
| [Remote keeper](docs/remote.md) | The cache's keeper from another thread: one binary protocol over a channel or a link. |
| [Channel](docs/channel.md) | Blocking or asynchronous RPC between two threads. |
| [Link](docs/link.md) | Calls both ways with values, or told with no answer; a waiting side answers the other's calls meanwhile, small word calls take turns in place, and bytes cross by where they lie - shared memory by its range, private bytes lent once. |
| [Ring](docs/ring.md) | A bounded one-writer, one-reader stream of records or of bytes, with backpressure and in-place writing; a byte ring's reader never waits, so it runs in an AudioWorklet. |
| [Lending](docs/lending.md) | A range lent to another thread and read there in place later; the lender claims it before writing it again, which stashes, waits or does nothing. |
| [Journal](docs/journal.md) | One writer or many, many readers; older records are overwritten, a writer never waits for readers, and a reader is told what it lost. |
| [Table](docs/table.md) | Named integer counters and rows one thread stores and any thread reads, with no request to the writer; or slots any thread claims and releases, named by handles a reuse makes stale. |
| [Identity](docs/lifecycle.md#one-identity-a-thread-and-its-fence) | One identity a thread, every primitive opened with it; a thread said gone is fenced from shared memory and what it held is repaired, even where the browser gives no end to wait for. |
| [Spans](docs/spans.md) | Byte spans of one range any thread places and gives, each its owner's, lent and taken back, given back for a thread said gone; values of 240 bytes or fewer packed many to a 512-byte grain. |
| [Dictionary](docs/dictionary.md) | Strings that only grow, each named by a word any thread reads once its count is published: a journal's interned names. |
| [Seqlock](docs/seqlock.md) | A block of words one thread writes and any thread copies whole with no lock; a reader that may not block (an AudioWorklet) never waits. |
| [Stamps](docs/stamps.md) | Which 4 KiB pages of a space were written since a watcher last looked (`createStamps`, in `@bottlify/cellar/advanced`): a stamp a page in the run's memory, read in place, a table a MiB of the space made at its first write, nothing missed. |
| [Words](docs/words.md) | Words guest code (x86 translated to WebAssembly) and host threads share by one contract - each operation's guest instruction and the wasm a translator emits for it: ordered loads, stores and read-modify-writes, a wait that serves meanwhile, a lock a guest takes with one `xchg`, and a ring many writers reserve in, guest and host, one reader reading in order. |
| [Bell](docs/bell.md) | Every wait of Cellar: it notifies only when a wait is registered, and a thread serves others while it waits (`serveWhileWaiting`). The word-level wait and wake a host builds its own protocol on are in `@bottlify/cellar/advanced`. |
| [Doorbell](docs/bell.md#doorbell) | One wait for several sources of work. |

## A machine's memory and page file

A run's shared memory is one object Cellar makes: `createMemory({ memory: { hot, limit } })` on the run's thread allocates it and lays out Cellar's head, and `openMemory(memory)` gives every other thread the same object, read from the memory itself ([Memory](docs/memory.md)). `hot` is the RAM, up to what the engine makes of a memory (a 64-bit memory where its addresses, `reserve`'s included, pass 4 GiB); `limit` is the commit limit, `hot` plus the page file's room on the disk, up to `hot + min(2 * hot, half the disk's room)`; one past it is switched to the most allowed and said on the console. `reserve` is address room past the RAM: a range placed there (`place(bytes, { reaching: true })`) holds no page of the RAM until a part of it is about to be written (`reach`), so a table indexed directly over a large space costs what its writes reach. A program's address space is another size: a space of up to 64 GiB maps onto that RAM through frames, its cold frames on the disk, whatever the memory's kind. No host computes an offset in the memory.

The cache's keeper can hold a machine's memory itself. Give it the memory (`openKeeper({ memory })`, an arena or the host's own `{ memory, take, give }`) and everything it holds lies there: its index, every body, its own account. Each thread is handed that memory and the index's root once (`keeper.shared`) and reads every body where it lies, so a guest's pages and the cache's bodies are one store under one budget, with no buffer outside it. The keeper is that machine's page file as well: `evict` writes pages out to the disk from where they lie and frees their memory, `restore` reads them back into place, and `drop` forgets a page freed, its copy on the disk with it ([Cache](docs/cache.md#one-memory)). `segmentAlign` makes every segment start on a frame the host names, so a body can be mapped straight into a program's pages.

The pages themselves can come from one account in the memory (`openPages`, `pageArena`), so a machine's RAM and the cache share them under one budget, and a space larger than that RAM maps onto them through a frame table (`openFrames`): cold frames go out to the keeper and come back on the access that needs them, clean frames of a file leave with no write and are read again from it, until the program makes them its own (`own`), as a write makes a page of an image a private copy ([Frames](docs/frames.md)).

## Install

```sh
npm install @bottlify/cellar
```

Two entries: `@bottlify/cellar` is the primitives above; `@bottlify/cellar/advanced` is what wiring and tools need past them (the saved index's files and packing, the placement words, the value codec, the bell's word-level waits, stamps and a shared section's store). Members the source marks `@internal` are Cellar's own wiring and are left out of the types ([API](docs/api.md)). Each [release](https://github.com/bottlify/cellar/releases) also carries `cellar.js`, `cellar.min.js`, the TypeScript declarations and checksums, for a page without a bundler; its notes are the [changelog](CHANGELOG.md). Every thread of a run uses the same version: the shared layouts are part of it.

## Quick start

A function in a worker, called from the page, and the page called back from the worker. The page makes the run's memory and attaches the worker; the worker joins; from then on they call each other over the link `attach` placed in the memory. No `postMessage` of your own.

**page.js**

```js
import { createMemory } from '@bottlify/cellar';

const run = await createMemory({ memory: { hot: 64 << 20 } });
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const { link } = await run.attach(worker, {
    handlers: { page: { log: text=>console.log(text) } },
});
link.serve();

console.log(await link.call('math', 'sum', [[1, 2, 3]])); // 6
await run.end(worker);
```

**worker.js**

```js
import { joined } from '@bottlify/cellar';

const here = await joined({
    handlers: { math: { sum: async values=>{
        await here.parent.call('page', 'log', [`summing ${values.length}`]);
        return values.reduce((a, b)=>a + b, 0);
    } } },
});
here.parent.serve();
```

`run.end(worker)` terminates the worker and says it gone: what it held in the memory comes back. Under node a worker's exit does that by itself. See [Memory](docs/memory.md#workers) and [Link](docs/link.md); for one thread asking another many small requests, [Channel](docs/channel.md).

## Which primitive?

- **Cache:** resources used by many workers, under one budget; optionally cold on disk.
- **Channel:** ask another thread to do something and return an answer.
- **Link:** two threads that call each other, nested, with values or a few words at a time.
- **Ring:** deliver commands or batches without overwriting unread data; build directly in shared memory with `reserve()` and `commit()`. In byte mode, a stream such as PCM read in any amounts, peeked ahead without consuming.
- **Journal:** logs, traces and measurements; each reader follows its own sequence and can miss old records without stopping the writer; with `writers: n`, many threads write one journal.
- **Lending:** hand a range to another thread to read in place later, without copying it unless you must write it first.
- **Pages and Frames:** a machine's RAM and a large address space over few pages, with a page file, for an emulator or anything whose addresses must stay put.
- **Identity:** one name a thread for every primitive, so a worker that ends, or is terminated, is cleaned up after without trusting it.
- **Table:** counters and figures a reader samples whenever it likes, stored where they change; with slots, a table of handles any thread claims and releases.
- **Bell / Doorbell:** wait for a change or for work from several rings.

## Performance

![Work handed to another thread: plain JS against Cellar](docs/threads.svg)

![Memory of a worker summing shared samples: postMessage against a channel](docs/memory.svg)

Each contract against the same behaviour written in plain JS with what the platform gives - `postMessage` over a `MessagePort`, `structuredClone`, an array, a `Map`, a `Set` - the same bytes delivered and the same order kept (`npm run bench:vs-js`). Whatever crosses to another thread costs 6 to 30 times less through Cellar. See [Benchmarks](docs/benchmarks.md) for every run, the quartiles, the bytes and collections an operation costs, the method and its limits.

## Requirements and important contracts

- Cross-origin isolation and `SharedArrayBuffer` for sharing memory between browser threads. Without shared memory, the cache can run within one thread.
- `WebAssembly.Memory` (shared where memory is shared) for the cache. `Atomics.waitAsync` is used where available; otherwise asynchronous waits poll. Node.js 24 or later at runtime and for the development tooling; CI uses the latest 24. In a browser, memory64 only for a memory past 4 GiB, `hot` and `reserve` together.
- Never block the browser's main thread. Use the asynchronous APIs there. Views handed out for reading or writing have limited lifetimes; follow each primitive's contract.
- A thread can see a shared `WebAssembly.Memory` at the length it had before another thread grew it. Build every view over memory another thread may have grown through `viewReaching`, which keeps the caller's view while it reaches far enough, asks the memory again only where it falls short, and never hands a shorter view. See [A memory grown by another thread](docs/cache.md#a-memory-grown-by-another-thread).
- Journal copies records into private scratch memory. Its cross-thread integrity check relies on how current engines implement sequentially consistent Atomics, not solely on the ECMAScript memory model. See [Journal](docs/journal.md#memory-ordering).
- Optional disk storage uses a single Keeper per directory. OPFS synchronous handles belong in a worker.
- The threads that share Cellar's memory are one program's and trust each other: a link's values, the remote keeper's requests and the shared words are read as the other side wrote them, with bounds checked against corruption, not against an adversary. Cellar is not an isolation boundary for untrusted code.
- A cache write reservation is its writer's until the writer commits it, abandons it or is said gone (`keeper.writerGone`); the host says that only once the writer's thread has stopped. See [Cache](docs/cache.md#writing-and-ownership).
- A thread of the pages, frames, quiet, a journal of many writers or a lending is said gone through its identity (`identities.gone(id)`) as soon as its host decides it is finished, terminated or not: it is fenced first, so a worker the browser has not yet stopped is refused rather than trusted. See [Lifecycle](docs/lifecycle.md#one-identity-a-thread-and-its-fence).
- A shared memory one thread grows can still show another its old, shorter buffer for a moment; Cellar asks again where a buffer looks short, and code of your own that reads such a memory must do the same. See [Cache](docs/cache.md#a-memory-grown-by-another-thread).

For browser isolation, a common starting configuration is `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`; ensure the page and its resources meet the policy.

## Documentation and examples

[API](docs/api.md) · [Memory](docs/memory.md) · [Lifecycle](docs/lifecycle.md) · [Cache](docs/cache.md) · [Frames](docs/frames.md) · [Account](docs/account.md) · [Remote keeper](docs/remote.md) · [Channel](docs/channel.md) · [Link](docs/link.md) · [Ring](docs/ring.md) · [Journal](docs/journal.md) · [Lending](docs/lending.md) · [Table](docs/table.md) · [Spans](docs/spans.md) · [Dictionary](docs/dictionary.md) · [Seqlock](docs/seqlock.md) · [Stamps](docs/stamps.md) · [Words](docs/words.md) · [Bell and Doorbell](docs/bell.md) · [A video editor](docs/editor.md) · [Benchmarks](docs/benchmarks.md)

[How Cellar works, drawn](examples/README.md) - diagrams and runnable examples.

## Develop

```sh
npm ci
npm run check
```

The check runs type checking, unit tests, integration gates, the memory and speed gates, lint, the text gate, the build and the package gate. `npm run build` writes the ES modules, declarations and checksums to `dist/`. GitHub CI runs the checks on a push to main; for a new version it makes the GitHub release and stages the version on npm, and a maintainer publishes it with 2FA (`npm stage approve`).

`npm run test:browser` runs the gates whose answer depends on the engine in a headless Chrome: the memory-ordering gate and its mutants, and the cases where a browser treats shared memory otherwise than Node.js (its text encoder and decoder refuse a shared view, its page thread may not block, OPFS's synchronous handles take shared views). They are the same case bodies Node.js runs (`src/*.cases.fixture.js`), served cross-origin isolated and driven over the DevTools protocol, so the gate needs a Chrome and no package. `CHROME` names the browser if it is not in a usual place. It is not part of `npm run check`; CI runs it on the arm Mac.

`npm run test:bench` is the speed gate ([`scripts/bench-gate.mjs`](scripts/bench-gate.mjs)): each workload of [`scripts/bench-workloads.mjs`](scripts/bench-workloads.mjs) - a cache put, reserve and hit, a journal commit and read, a ring record, a table add, an account take, a channel and a link round trip - on this tree and on the last release, the commit [`bench/reference.json`](bench/reference.json) names: one workload at a time, a fresh process a value, the trees by turns, the release twice so that a machine that moved is seen. A workload whose median ratio is past 1.03 in 7 rounds is measured afresh in 20, and slower only where all of the 95% interval is past it, twice in a row. One the release has not, fails on, or that the machine moved is named as not judged. Every value is kept in a file. It runs on a quiet machine by itself, not on CI's shared runners; that each workload still runs, on both trees, is a unit test (`src/bench.test.js`).

## License

[MPL-2.0](LICENSE).
