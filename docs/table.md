# Table - numbers one thread stores, any thread reads; slots any thread claims

[Home](../README.md) · [Journal](journal.md) · [Ring](ring.md)

A table is rows of integer columns in shared memory. One thread stores numbers where they change - counters, a row per worker, a ring of the last frames - and any thread reads them whenever it likes, without asking the writer. Column names are fixed when the memory is made and travel with it. A string belongs elsewhere (a dictionary, a journal record); the table holds its id.

For a private table, pass `local: true` to `createTableMemory`. Keep **all**
access to that table on one thread, including reads. This is a promise by
the caller. Ordinary cells then use pairs of 32-bit words without an
intermediate `BigInt`. Another thread reading concurrently could see half a
value. The descriptor and header must agree on this flag. Slot generations,
counts, ranges and column widths stay the same.

## Example

```js
// engine.worker.js
import { createTableMemory, openTable } from '@bottlify/cellar';
const memory = createTableMemory({ rows: 1, columns: ['frames', 'gpuNs'] });
postMessage({ counters: memory });
const counters = openTable(memory);
counters.use(1);
function frameShown(gpuMs){
    counters.add(0, 0, 1);
    counters.add(0, 1, gpuMs * 1e6);      // a time in an integer unit: nanoseconds
}
```

```js
// page.js - worker already created by the application
import { openTable } from '@bottlify/cellar';
worker.onmessage = ({ data })=>{
    const counters = openTable(data.counters);
    setInterval(()=>console.log(counters.row(0)), 1000); // { frames, gpuNs }
};
```

## API

`createTableMemory({ rows, columns, counting, slots, local, memory, at })` makes the memory: `{ buffer, rows, columns }` with `at` where nonzero, `slots` and `local` where true and `counting` where nonempty (the columns that only grow), a `SharedArrayBuffer` of its own or the range at `memory`, `at` (`tableBytes`), and a copy of the names; post it as it is. `openTable(memory)` opens it on any thread, by the columns it was made with; memory not made as a table of that shape is refused with `WrongLayout` (a `RangeError`): its header keeps its layout word, rows, width, slots and one word of its columns' names and which of them count, so a table opened under other names, in another order or with other counting columns is refused, never read under the wrong names.

- Writing: `set(row, column, value)` and `add(row, column, amount)`. `use(count)` publishes how many rows carry something. `advance()` takes the next row of a ring and returns its index; until the ring is full it also counts the row as in use. The ring keeps its place and whether it lapped in words of their own, not in `written()`, so they hold however long it runs: `written()` wraps at 32 bits, the place and the rows in use do not. `use` and `advance` are for two kinds of table (one written by row, one a ring); `advance` after `use` goes on from where the last `advance` left off.
- Reading: `get(row, column)`, `used()`, `written()` (rows ever taken by `advance`, an unsigned 32-bit count that wraps; a diagnostic, not the ring's place), `row(index)` as an object by column name, `all()` the rows in use, oldest first once a ring has lapped.

The table does not grow: its shape is fixed when it is made. A row or column outside it, a value a cell cannot hold (past 2^53 either way, an add included) and a claim's type or owner of that kind are refused with a `RangeError` before anything is stored, so a reader never sees a refused value.

## Slots

`createTableMemory({ rows, columns, slots: true })` makes a table of slots: rows any thread claims and releases, such as a table of handles to objects shared across threads. Its rows' columns are `type` and `owner`, then `columns` (`table.columns` says all of them); the memory names `columns` as given, and `openTable` adds the two in the one place `createTableMemory` does, so a table of slots is opened by the columns it was made with, the same form as any table. A description that names `type` and `owner` itself is refused.

```js
const memory = createTableMemory({ rows: 4096, columns: ['object'], slots: true });
const handles = openTable(memory);                 // on any thread
const handle = handles.claim(EVENT, processId);    // -1 where every row is held
const row = handles.slot(handle);                  // -1 once released: a stale handle
handles.set(row, 2, objectId);
handles.release(handle);
handles.releaseOwner(processId);                   // a process's end: how many released
```

- `claim(type, owner)` takes a free row, writes its `type` and `owner` and zeros in the rest, and answers a handle; `slot(handle)` the row a handle holds, or -1; `release(handle)` true where it released it; `owned(owner)` the handles an owner holds; `releaseOwner(owner)` releases them. `used()` is the rows held, `written()` the claims ever made, `all()` the rows held. `use` and `advance` throw on a table of slots, `claim` and the rest on a table without.
- **A handle names a row and a generation**: `generation * rows + row`, never 0. Each row has a word of its own, its generation and its state (free, being claimed, held), changed only by `Atomics.compareExchange`: a claim moves a free row to being claimed under the next generation, writes its cells, then stores it held; a release moves it from held under the handle's generation back to free. A handle kept past its release is refused once the row is claimed again (ABA), until the row's generation comes round again after 2^29 - 1 claims. Rows are at most 2^24, so a handle is exact in a double.
- **No lock.** A claim starts looking at the row after the last claim's (`written()`), so a row freed is not the next one taken, and passes over rows another thread holds or is claiming. A table with no free row answers -1 after one look at each.
- **The holder writes its row.** While a thread holds a row it is the row's one writer, under the rules above for every cell. Another thread reads it as any reader does; a read made between two answers of `slot(handle)` that agree is of the row that handle held. `owned` reads a row's `owner` between two looks at the same held word, so it never names a row held by another owner's later claim; a row released between `owned` and `release` is not released twice.

[`src/table.itest.js`](../src/table.itest.js) has four threads claim and release rows of a table too small for all of them, each stamping and checking the rows it holds and checking that every handle it released stays refused, and then releases one owner's rows from the main thread.

## What a reader sees

- **One writer.** A table is written by one thread; `add` reads a cell before it stores it, so two writers lose counts.
- **One kind of cell: a 64-bit integer.** A cell is a `BigInt64Array` element, exact within 2^53 either way of zero. A value set or added is rounded to the nearest integer; one that is not finite, or that would pass 2^53 either way, throws and nothing is stored. A figure with a fraction goes in an integer unit its column's name says - a time in nanoseconds (`gpuNs`), a share in parts per million (`hitPpm`) - and the reader converts it.
- **Each cell whole, by the standard.** The writer stores and adds through `Atomics`, and a reader loads through `Atomics`: an atomic access of a `BigInt64Array` element is no-tear (ECMA-262, the memory model's `IsNoTearConfiguration`), where a plain one is not, so a reader sees the old value or the new. A cell kept as two 32-bit words and read high, low, high is not whole: a writer that stores twice between the reader's looks and leaves the high word as it was (-1, 5, -3; or 1, 2^32 + 2, 3) hands it a value no write made, and a version kept in a finite word only makes that rarer.
- **A counting column only grows.** `createTableMemory({ rows, columns, counting: ['bytes', 'writes'] })` names the columns that are only added to, by an amount not below zero, as a count of bytes or of calls is at every call: `set` on one throws, and so does an add below zero. Its cell is a low and a high `Uint32` word with no BigInt made: an add that does not carry is one plain store of the low word, no-tear by the standard; one that carries marks the high word busy (a word no count within 2^53 has), then stores the low word and the next high through `Atomics`. A reader loads high, low, high and reads again while the two differ or the high is busy; a cell whose words do not agree for a second is said as half-written. The high word only grows, so the same word seen twice is a high part written once, never one gone and come back: the two-word cell is whole for a count, where for a value that goes down it is not.
- **What it costs.** Node 22.23.5, 4 cores, load average 7 to 8 (a test run beside it), 20 M operations, 7 runs an arm in each of two processes an arm, alternated, the median of each. A counting column: an `add` 3.4 and 2.8 ns, two adds to an 8-row table, as a writer that counts bytes and writes at every write does, 7.5 and 5.9 ns, nothing made. Any column through `Atomics` on its 64-bit word: an `add` 22.5 and 22.3 ns, two adds 53.3 and 54.4 ns, with a BigInt made each; set it where something happens a few thousand times a second (a quantum, a frame). Reading a 512 x 10 table with `all()` 140 to 230 µs. The two-word cell before either: an add 2.4 ns, two adds 3.8 ns.
- **A row is not read whole.** A reader that looks while the writer fills a row may take some cells new and some old. `advance()` counts its row before the writer fills it, so a reader may see a newly taken ring row still holding the values of the lap before.
- **Published counts.** `use` and `advance` store their counts with `Atomics.store`, and a reader loads them with `Atomics.load`. The writer's plain stores before a count's store happen before a reader's reads after it loaded that count (ECMA-262, the memory model's happens-before through a synchronizes-with of the two `Atomics` accesses), so rows filled before a count was published are seen filled by a reader that read that count.

[`src/table.test.js`](../src/table.test.js) holds these with readers on other threads: two readers watch one cell stored two million times with values whose both words change, one watches a counter that carries every other add, a read made between a writer's two stores is one of them, and a reader checks every row it was told about by `use`.
