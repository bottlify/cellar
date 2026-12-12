# Words - words guest code and host threads share

[Home](../README.md) · [Bell](bell.md) · [Verification](verification.md)

A translator that runs x86 code as WebAssembly in one shared memory has words that both its guest code and host threads in JS read and change: a flag that says go on, an interrupt, a slot's state, a revision, a lock over a device, a ring of commands the guest writes and a host thread reads. Each word has to mean the same thing whoever touches it, and a host must be able to wait on it without polling. This page is that contract: the layout of each word, the operation each side uses, the instruction sequence a guest uses for it, and the WebAssembly the translator must emit so that what JS is promised holds.

Two things, one set of operations under them:

- **Words** (`openWords`): a block of 32-bit words with sequentially consistent loads, stores and read-modify-writes, and a wait on a word that serves the thread's hook meanwhile.
- **A lock** over a word (`words.lock(index)`): three states, a guest's fast path one `xchg` and no host call.

The guest side is a contract, not code: Cellar ships no guest routines. The tests build the guest's sequences as WebAssembly by hand ([`src/words-guest.fixture.js`](../src/words-guest.fixture.js)) and race them against JS on threads of their own, so the contract is tested as a translator emits it.

## Example

```js
// the host: words at byte 4096 of the run's memory, laid out by the host
import { openWords } from '@bottlify/cellar';
const words = openWords({ memory, at: 4096, count: 8 }); // 8 words, the count of waits after
const deviceLock = words.lock(0);
worker.postMessage({ words: words.place }); // a plain value: the worker opens the same words

// a guest's traps, the host functions its sequences call
const traps = {
    lockContended: ()=>deviceLock.contended(),        // its xchg found the lock held
    lockWake: ()=>deviceLock.wakeOne(),               // its release found sleepers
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

## The lock

`words.lock(i)` is the lock of word `i`: `LOCK_FREE` (0), `LOCK_HELD` (1), `LOCK_SLEEPERS` (2, held with a thread asleep or going to sleep on it), a futex lock's three states.

A guest:

```nasm
take:   mov   eax, 1
        xchg  [lock], eax         ; i32.atomic.rmw.xchg
        test  eax, eax
        jnz   .held               ; trap: lock.contended(), which returns with the lock held
release:
        xor   eax, eax
        xchg  [lock], eax         ; i32.atomic.rmw.xchg
        cmp   eax, 2
        je    .sleepers           ; trap: lock.wakeOne()
```

Uncontended, a take and a release are one `xchg` each and no host call; the gate counts them. A guest's `xchg 1` over a 2 loses no sleeper: the thread that did it found the lock held, so it calls `contended`, whose first act is `xchg 2`. A release between the two finds 1 and wakes nobody, but then that `xchg 2` finds the lock free and takes it in state 2, so its own release wakes. Every thread sleeps on 2, and every thread that left a 2 as 1 puts it back before it sleeps or holds the lock in state 2: wherever one sleeps, a release that finds 2 is to come.

A host: `take(timeoutMs)` (a compare-exchange from free, else as `contended`), `takeAsync`, `tryTake()`, `release()` (`xchg 0`, a notify of one where it was 2; a release of a free lock throws and changes nothing). `contended(timeoutMs)` is the host's half of a guest's take: `xchg 2` until it finds the lock free, sleeping on 2 between, serving the hook; it answers whether it took it. `wakeOne()` is the host's half of a guest's release. `state()` is for diagnostics, `byte` the lock word's address for the guest.

**No dead holder is repaired.** Cellar's owned lock (`lockOwned`, [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)) puts its holder's identity in the word, so a holder said gone can be found and broken. A guest holder has no thread identity to put there: its take is an `xchg` of a constant, and the word's spare values are the three states. An owned guest lock would need the take to be a `lock cmpxchg` of a per-thread id with the sleepers kept elsewhere - two words and a host call where this has one instruction - and breaking it would hand the next holder whatever half-done state the dead guest left, which no host can repair for it. So a guest thread that ends holding the lock leaves it held, and a host that stops a guest thread inside its section ends that guest's process.

## Verification

- [`src/words.test.js`](../src/words.test.js): every operation against a sequential model, in JS and in the guest's wasm, 20 000 random steps; the lock's states, a guest's uncontended section of 100 000 takes making no host call, a guest's release waking through its trap.
- [`src/words.itest.js`](../src/words.itest.js), each thread a worker: four takers of the lock (two guests, two hosts) incrementing a plain word, none lost, the guests calling the host for a held lock and to wake a sleeper; four threads racing `or`, `and`, compare-exchange counts and `xchg` tickets against what a sequential model allows.
