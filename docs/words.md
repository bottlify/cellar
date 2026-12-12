# Words - words guest code and host threads share

[Home](../README.md) · [Bell](bell.md) · [Verification](verification.md)

A translator that runs x86 code as WebAssembly in one shared memory has words that both its guest code and host threads in JS read and change: a flag that says go on, an interrupt, a slot's state, a revision, a lock over a device, a ring of commands the guest writes and a host thread reads. Each word has to mean the same thing whoever touches it, and a host must be able to wait on it without polling. This page is that contract: the layout of each word, the operation each side uses, the instruction sequence a guest uses for it, and the WebAssembly the translator must emit so that what JS is promised holds.

**Words** (`openWords`): a block of 32-bit words with sequentially consistent loads, stores and read-modify-writes, and a wait on a word that serves the thread's hook meanwhile.

The guest side is a contract, not code: Cellar ships no guest routines. The tests build the guest's sequences as WebAssembly by hand ([`src/words-guest.fixture.js`](../src/words-guest.fixture.js)) and race them against JS on threads of their own, so the contract is tested as a translator emits it.

## Example

```js
// the host: words at byte 4096 of the run's memory, laid out by the host
import { openWords } from '@bottlify/cellar';
const words = openWords({ memory, at: 4096, count: 8 }); // 8 words, the count of waits after
worker.postMessage({ words: words.place }); // a plain value: the worker opens the same words

// a guest's traps, the host functions its sequences call
const traps = {
    wordWake: index=>words.wake(index),               // it changed a word a host may wait on
};

// a host thread waits for word 1 to leave 0, serving its hook meanwhile
words.wait(1, 0);
```

## The memory model, both sides

**x86 is TSO.** An aligned `mov` load of a word is an acquire, an aligned `mov` store a release, and a locked instruction - `xchg` with a memory operand (locked without a prefix), `lock cmpxchg`, `lock or`, `lock and`, `lock xadd` - is sequentially consistent. The one reordering TSO allows is a store followed by a load of another word: the load may be satisfied while the store waits in the store buffer. A plain `mov` load is therefore not a sequentially consistent load, and a `mov` store followed by a `mov` load is no Dekker pair.

**JS and WebAssembly.** `Atomics.*` and `i32.atomic.*` are sequentially consistent; there is no acquire or release alone. A plain access racing another thread's carries no ordering at all: an engine may keep a plain load out of a loop, and an arm64 host reorders plain accesses freely. A sequentially consistent write read by an atomic read orders what came before the write before what comes after the read (the happens-before every JS engine gives).

**Every wake here is one pattern**: a side stores what it publishes and then loads whether anyone sleeps; the sleeper counts itself and then loads what it waits for. With both pairs sequentially consistent, one of the two sees the other's store: the publisher wakes the sleeper, or the sleeper sees the publish and does not sleep. With a `mov` store the guest could miss the sleeper while the sleeper misses its store - a lost wake. So a guest publishes with a locked instruction wherever it then looks for a sleeper.

**What the translator must emit**, for every guest access to one of these words:

| Guest instruction | WebAssembly | Why |
| --- | --- | --- |
| `mov r32, [word]` | `i32.atomic.load` | x86's acquire; wasm has only sequentially consistent, which is stronger and allowed. A plain `i32.load` may be hoisted or reordered. |
| `mov [word], r32` | `i32.atomic.store` | x86's release, likewise. |
| `xchg [word], r32` | `i32.atomic.rmw.xchg` | |
| `lock cmpxchg [word], r32` | `i32.atomic.rmw.cmpxchg` | `eax` the expected value and the answer, ZF whether it was. |
| `lock or [word], r32` / `lock and` | `i32.atomic.rmw.or` / `.and` (answer dropped) | The old value, which the wasm form answers, needs a `lock cmpxchg` loop on x86. |

Every word lies at a multiple of 4: a wasm atomic on any other address traps, and a locked x86 instruction across a line is a split lock. A translator that cannot tell which guest accesses touch shared words emits atomic accesses for every aligned 32-bit guest load and store, which is the general correct mapping of a multithreaded x86 guest; one that knows (the host lays these words out, and its own guest routines touch them) emits them there.

## Words

`openWords({ memory, at, count })` opens `count` words at byte `at` (a multiple of 4) of a shared `WebAssembly.Memory` or `SharedArrayBuffer`; `wordsBytes({ count })` is `4 * (count + 1)`. They are opened, never made: no layout word, any value is one, the host laid them out, and every thread opens the same place - `words.place` is the value it was opened with, to post.

| Byte | Word |
| --- | --- |
| `at + 4 * i` | word `i`, for `i` below `count` |
| `at + 4 * count` (`words.sleepsByte`) | the count of host waits asleep on any word of the block |

| Operation | JS | Guest |
| --- | --- | --- |
| load | `words.load(i)` | `mov eax, [w]` |
| store | `words.store(i, v)` | `mov [w], eax` - or `xchg [w], eax` where a wake follows |
| or, and (the word before) | `words.or(i, bits)`, `words.and(i, bits)` | `lock or [w], eax`; the old value by a `lock cmpxchg` loop |
| xchg (the word before) | `words.xchg(i, v)` | `xchg [w], eax` |
| cmpxchg (the word before) | `words.cmpxchg(i, expected, v)` | `lock cmpxchg [w], ecx` with `eax = expected` |
| wait | `words.wait(i, seen, timeoutMs)`, `waitAsync` | none: a guest calls the host |
| wake | `words.wake(i)` after the change | the change by a locked instruction, then `mov eax, [sleeps]` / `test eax, eax` / `jnz` a trap that calls `words.wake(i)` |

An index outside the block is a `RangeError`. `wait` blocks until the word is no longer `seen` (`'moved'`, `'woke'`, `'timed-out'`), spinning a moment first and serving the thread's hook between sleeps, as every wait of Cellar does ([Bell](bell.md#serving-while-waiting)); where the thread may not block it throws `CannotWait` before it counts itself. It counts itself on the block's count of waits, then looks at the word, then sleeps: a change by a locked instruction followed by a load of the count either sees it counted and wakes it, or was made before its look.

## Verification

- [`src/words.test.js`](../src/words.test.js): every operation against a sequential model, in JS and in the guest's wasm, 20 000 random steps; a wait moved, timed out, refused where the thread may not block, and serving the hook.
- [`src/words.itest.js`](../src/words.itest.js), each thread a worker: four threads racing `or`, `and`, compare-exchange counts and `xchg` tickets against what a sequential model allows.
