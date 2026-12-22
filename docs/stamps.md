# Stamps - which pages were written since a watcher last looked

[Home](../README.md) · [Frames](frames.md) · [Memory](memory.md)

Stamps say which 4 KiB pages of a space were written since a watcher last looked: a host that copies a guest's buffers to the GPU, or rebuilds what it derived from guest memory, marks every write it makes or sees and asks, once a frame, what changed under each range it keeps. `createStamps(run)` (`@bottlify/cellar/advanced`) makes them over a space of any width, addresses past 4 GiB included, for the one thread that marks and watches them: each 1 MiB region of the space written gets a table of its own in the run's memory, placed at its first mark, and a region never written takes nothing.

## Example

```js
import { createStamps } from '@bottlify/cellar/advanced';
const stamps = createStamps(run);          // run: its place, give and memory
stamps.mark(address, length);              // a write of guest memory
const texture = stamps.watch(base, bytes);
const changed = texture.take(base, bytes); // pages (address / 4096) written since the last take
stamps.close();                            // every region's table given back
```

## API

- `createStamps(run)`: stamps over `run` - an object with `place`, `give` and `memory`, as a run's memory is ([Memory](memory.md)). Its regions are kept by the thread that made it, so that thread marks and watches.
- `mark(address, length)`: stamps every page the bytes touch (none for a length of 0); a byte address is any safe integer. A region marked for the first time places its table (`run.place`), and a place refused is thrown as the place throws it (a `RangeError`), nothing marked: a mark across regions places every table it needs first and gives back the ones it placed where one is refused.
- `watch(address, length)`: a watcher of those bytes, which places nothing. Its last look is a cursor a range of its own, so watchers cost nothing in the memory.
- `watcher.take(from, bytes)`: the numbers of the pages in that part of the watched range written since this watcher's last take of them, ascending, absolute (`address / 4096`). Only the pages it covers move on, so a range can be taken in parts. A watcher's first take lists what was marked before it was made too. A watcher that has not looked for 2^29 takes of a region's clock may list the whole range again ([The clock's wrap](#the-clocks-wrap)). With an array of the caller's, `take(from, bytes, into)` writes them into it from 0 and answers how many, making nothing; what it held past them stays.
- `watcher.changed(from, bytes)`: what `take` does, answering only how many pages it listed - for a caller that asks whether the bytes were written, which then makes nothing a call.
- `close()`: every region's table given back; a call after it throws.

## A region's table

In each 1 MiB region, every page, every 64 KiB block and the region itself (its top) have a 32-bit stamp in the run's memory, read in place as a frame table is. The table is laid out so that any number of threads could mark and take at once; what follows is the order that makes a mark never missed.

## Ordering

The stamp source is one clock in the head, which only a take moves: a take adds one to it, then lists the pages whose stamp is at or past where its watcher's last take left it, from the tops down - a top behind passes its 256 pages by, a block behind its 16. A mark reads the clock, raises the top, block and page words it touches to it, coarsest first (a compare-exchange where the word is behind, nothing where it is already there), and loads the clock again: where a take moved it meanwhile, it marks again with the newer stamp. Writers on many threads share a line they only read.

Two loads are sequentially consistent, as they order a mark against a take's add: the mark's second load of the clock, and the take's load of each top. A mark whose second load found the clock unmoved raised its words before any take moved the clock past its stamp, so every take after that sees them; one that found it moved raises them to the newer stamp, which the next take lists. So **a mark done before a take begins is listed by that take; one racing it, by it or by the next; a page may be listed twice, never missed.**

The rest is read plainly, as an atomic load costs several plain ones (see Measured):

- A mark's first read of the clock: a stale stamp is caught by the second load.
- A word before its raise: a word only rises, so a plain load answers at most what the word holds - one at or past the stamp is, and one behind is raised by a compare-exchange, the real check.
- A mark whose pages are all at the stamp already raises nothing more: whoever raised a page had raised the top and the block over it first.
- A take's blocks and pages: each is read after the atomic load of its top, which no machine lets a later load pass - an atomic load is at least an acquire on every machine JavaScript runs on. The JavaScript memory model on its own gives a plain load no order against an atomic one of another word; that order is the machine's.

A word that went back - a mark that read the clock before a take moved it, storing after a later mark - would put the page, or a word that leads a take to it, behind that mark's stamp, and the next take would pass the page by.

The ordering gate ([`src/ordering.cases.fixture.js`](../src/ordering.cases.fixture.js), its race in [`src/stamps-race.fixture.js`](../src/stamps-race.fixture.js), in node and in a browser) races two marking threads over the same 64 pages against a taking one and fails on any mark done before a take that no take from its start on listed, or on a race in which marks met too few takes to show anything. Its mutants must each be killed (`npm run test:ordering`), beside a matched control written by hand with neither the clock looked at again nor a word raised, which loses marks on any machine: a mark that does not look at the clock again; a page's, a block's or a top's word stored rather than raised; a mark that raises its pages before their tops and blocks. The two sequentially consistent loads are not gated. Made plain (the mark's second load of the clock, or the take's loads after its add), they lose a mark only where a load passes an atomic update, and there the race shows it too rarely to fail on: on GitHub's ARM runner each lost a mark in one run and none in over five million takes in another, and on an Apple M1, whose atomics V8 makes with the LSE instructions, a plain load after them never passed. They rest on the reasoning above.

## The clock's wrap

A stamp is 0 for never, and the clock skips 0. Two stamps compare by their difference as an int32, which holds while they lie within 2^31 of each other: the take that moves the clock onto a multiple of 2^29 raises every stamp more than 2^29 behind it to one step past that, so none is ever much more than 2^30 behind, and a watcher that has not looked for 2^29 takes lists every page of its range. Both can only list a page again, never hide one written since. A second counter in the existing header counts window maintenance passes. There are seven per full turn because the clock skips zero. A watcher samples the count before advancing the clock and checks it again afterwards. Three or more passes since the previous sample force a full listing even if the 32-bit clock has returned to the same value. This assumes fewer than 2^32 maintenance passes between looks and that all threads taking stamps run the updated code. Marks do no extra work. Tests skip empty ticks between boundaries and perform the actual maintenance steps through one and two whole turns.

## Measured

In [`scripts/bench-workloads.mjs`](../scripts/bench-workloads.mjs), each against what a host kept before - a map of arrays by MiB, a stamp a page and a block from a counter added to at each mark, and a watcher's array of what it saw: `stamps mark 4 KiB` (a page written again: the hot path), `stamps mark 256 KiB` (five blocks from a byte inside a page), `stamps take 16 MiB, 1 page changed` and `stamps take 16 MiB, nothing changed`.

The map is one thread's, its stores plain. A mark of pages at the stamp already is one sequentially consistent load (the clock looked at again) and plain loads, a word behind raised by a compare-exchange; a take is the add, an atomic load a top over its range and plain loads under the tops that changed. On one machine (Node 24.22, Linux, an Intel Xeon at 2.10 GHz, 4 cores, 2026-12-13; the power plan not recorded) an `Atomics.load` of a shared word cost 6 to 8 ns against under 1 ns for a plain load. Seven rounds alternated with the map, each workload in a process of its own, each the median of five runs (medians, quartiles in brackets, ns). Measured on the table's earlier layout, whose mark also read a word of its 64 MiB region; the layout of one level a cache line after the head is not measured yet:

| Workload | Stamps | Map |
| --- | --- | --- |
| mark 4 KiB | 19.3 [19.2-19.8] | 12.4 [12.1-12.6] |
| mark 256 KiB | 116 [112-118] | 364 [361-372] |
| take 16 MiB, 1 page changed | 341 [333-354] | 1911 [1902-1925] |
| take 16 MiB, nothing changed | 58 [57-62] | 1803 [1773-1822] |

The 7 ns a mark of a page costs past the map is its one sequentially consistent load. The state of an opening is in its fields, so a thread that opens several stamps pays no more: the five workloads in one process, 22 to 23 ns. What the map did not give is the price: any thread marks and any thread takes, with no mark done before a take ever missed.
