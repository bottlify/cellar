# Words - words guest code and host threads share

[Home](../README.md) · [Bell](bell.md) · [Ring](ring.md) · [Verification](verification.md)

A translator that runs x86 code as WebAssembly in one shared memory has words that both its guest code and host threads in JS read and change: a flag that says go on, an interrupt, a slot's state, a revision, a lock over a device, a ring of commands the guest writes and a host thread reads. Each word has to mean the same thing whoever touches it, and a host must be able to wait on it without polling. This page is that contract: the layout of each word, the operation each side uses, the instruction sequence a guest uses for it, and the WebAssembly the translator must emit so that what JS is promised holds.

Three things, one set of operations under them:

- **Words** (`openWords`): a block of 32-bit words with sequentially consistent loads, stores and read-modify-writes, and a wait on a word that serves the thread's servers (`serveWhileWaiting`) meanwhile.
- **A lock** over a word (`words.lock(index)`): three states, a guest's fast path one `xchg` and no host call.
- **A ring of many writers** (`openWritersRing`): records guest and host writers reserve by a compare-exchange, each record's length word published last, one host reader that reads them in reservation order and never passes one not ready.

The guest side is a contract, not code: Cellar ships no guest routines. The tests build the guest's sequences as WebAssembly by hand ([`src/words-guest.fixture.js`](../src/words-guest.fixture.js)) and race them against JS on threads of their own, so the contract is tested as a translator emits it.

## Example

```js
// the host: words at byte 4096 of the run's memory, laid out by the host
import { createRingMemory, openWords, openWritersRing } from '@bottlify/cellar';
const words = openWords({ memory, at: 4096, count: 8 }); // 8 words, the count of waits after
const deviceLock = words.lock(0);
const commands = createRingMemory({ mode: 'writers', capacity: 1 << 20, memory, at: ringAt });
worker.postMessage({ words: words.place, commands }); // plain values: the worker opens the same

// a guest's traps, the host functions its sequences call
const ring = openWritersRing(commands);
const traps = {
    lockContended: ()=>deviceLock.contended(),        // its xchg found the lock held
    lockWake: ()=>deviceLock.wakeOne(),               // its release found sleepers
    ringRoom: length=>ring.waitRoom(length, 1000),    // no room: wait, then it tries again
    ringWake: ()=>ring.wakeReader(),                  // its publish found the reader asleep
};
const { reserved, read, closed, bellSleeps, data, capacity } = ring.layout; // for the translator
```

```js
// the graphics worker: the ring's one reader
const ring = openWritersRing(commands);
for (;;)
{
    if (ring.drainAt((bytes, at, length)=>run(bytes, at, length)) === 0)
    {
        ring.wait(); // counted asleep before it looks: a record published after the look wakes it
    }
}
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
| `lock xadd [word], r32` | `i32.atomic.rmw.add` | The word before in the register, as the wasm form answers it. |
| `lock or [word], r32` / `lock and` | `i32.atomic.rmw.or` / `.and` (answer dropped) | The old value, which the wasm form answers, needs a `lock cmpxchg` loop on x86. |
| `mov [body], r32` (a record's body) | `i32.store` | Ordered before the length by the length's locked publish, read after the reader's atomic load of it. |

Every word lies at a multiple of 4: a wasm atomic on any other address traps, and a locked x86 instruction across a line is a split lock. A translator that cannot tell which guest accesses touch shared words emits atomic accesses for every aligned 32-bit guest load and store, which is the general correct mapping of a multithreaded x86 guest; one that knows (the host lays these words out, and its own guest routines touch them) emits them there.

## Words

`openWords({ memory, at, count })` opens `count` words at byte `at` (a multiple of 4) of a shared `WebAssembly.Memory` or `SharedArrayBuffer`; `wordsBytes({ count })` is `4 * (count + 1)`. They are opened, never made: no layout word, any value is one, the host laid them out, and every thread opens the same place - `words.place` is the value it was opened with, to post.

| Byte | Word |
| --- | --- |
| `at + 4 * i` (`words.byteOf(i)`) | word `i`, for `i` below `count` |
| `at + 4 * count` (`words.sleepsByte`) | the count of host waits asleep on any word of the block |

| Operation | JS | Guest |
| --- | --- | --- |
| load | `words.load(i)` | `mov eax, [w]` |
| store | `words.store(i, v)` | `mov [w], eax` - or `xchg [w], eax` where a wake follows |
| add (the word before) | `words.add(i, delta)`, wrapping at 32 bits | `lock xadd [w], eax`, the word before in `eax` |
| or, and (the word before) | `words.or(i, bits)`, `words.and(i, bits)` | `lock or [w], eax`; the old value by a `lock cmpxchg` loop |
| xchg (the word before) | `words.xchg(i, v)` | `xchg [w], eax` |
| cmpxchg (the word before) | `words.cmpxchg(i, expected, v)` | `lock cmpxchg [w], ecx` with `eax = expected` |
| wait | `words.wait(i, seen, timeoutMs)`, `waitAsync` | none: a guest calls the host |
| wake | `words.wake(i)` after the change | the change by a locked instruction, then `mov eax, [sleeps]` / `test eax, eax` / `jnz` a trap that calls `words.wake(i)` |

An index outside the block is a `RangeError`. `wait` blocks until the word is no longer `seen` (`'moved'`, `'woke'`, `'timed-out'`), spinning a moment first and serving the thread's servers between sleeps, as every blocking wait of Cellar does ([Bell](bell.md#serving-while-waiting)); where the thread may not block it throws `CannotWait` before it counts itself. It counts itself on the block's count of waits, then looks at the word, then sleeps: a change by a locked instruction followed by a load of the count either sees it counted and wakes it, or was made before its look.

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

A host: `take(timeoutMs)` (a compare-exchange from free, else as `contended`), `takeAsync`, `tryTake()`, `release()` (`xchg 0`, a notify of one where it was 2; a release of a free lock throws and changes nothing). `contended(timeoutMs)` is the host's half of a guest's take: `xchg 2` until it finds the lock free, sleeping on 2 between - at once, and counted nowhere, as the 2 says a thread sleeps - serving the thread's servers; it answers whether it took it. A take whose time runs out makes one exchange more, and that exchange is its answer: a release that lands between the wait's end and the exchange is taken, so a take that answers false never holds the lock. `take`, `contended` and `takeAsync` make that one decision; the wait on the event loop alone counts itself, as it has no uncounted form. `wakeOne()` is the host's half of a guest's release. `state()` is for diagnostics, `byte` the lock word's address for the guest.

**No dead holder is repaired.** Cellar's owned lock (`lockOwned`, [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)) puts its holder's identity in the word, so a holder said gone can be found and broken. A guest holder has no thread identity to put there: its take is an `xchg` of a constant, and the word's spare values are the three states. An owned guest lock would need the take to be a `lock cmpxchg` of a per-thread id with the sleepers kept elsewhere - two words and a host call where this has one instruction - and breaking it would hand the next holder whatever half-done state the dead guest left, which no host can repair for it. So a guest thread that ends holding the lock leaves it held, and a host that stops a guest thread inside its section ends that guest's process.

## The ring of many writers

`createRingMemory({ mode: 'writers', capacity, memory, at, align, bell })` places it: a ring's control block and doorbell ([Ring](ring.md)), then `capacity` bytes, every byte zero. `openWritersRing(memory)` opens it on any thread; a ring of one writer opened as one of many, or the other way round, is `WrongLayout`. Its `layout` gives every address a guest needs, as bytes of the memory:

| `layout.` | Word | Who writes it |
| --- | --- | --- |
| `reserved` | bytes ever reserved, wrapping at 2^32: the cursor | writers, by `lock cmpxchg` |
| `read` | bytes ever read and freed | the reader |
| `closed` | not zero once either side closed the ring | either |
| `bellSleeps` | the count of the reader's waits asleep on its doorbell | the reader |
| `data`, `capacity` | the records, a power of two of at least 64 bytes | |
| `align`, `maxRecord` | 4 (or 8): a record's head and its body's alignment; the longest record, `capacity / 2 - align` | |

A record is a length word, then its body, its room rounded up to `align`; its length word is 0 until the record is published, and its length is at least 1. A record that would run past the end is put at the start, and the tail it skips gets the length word `0xFFFFFFFF` (the ring's wrap). A guest writes a record of `length` bytes so (align 4; `need = 4 + ((length + 3) & ~3)`, `mask = capacity - 1`):

```nasm
again:  mov   ecx, [closed]          ; i32.atomic.load: not zero, the ring is closed
        test  ecx, ecx
        jnz   .closed
        mov   edx, [read]            ; i32.atomic.load, before the cursor: never past it
        mov   eax, [reserved]        ; i32.atomic.load: w
        ; tail = capacity - (w & mask); skip = tail < need ? tail : 0
        ; (w - read) + skip + need > capacity: no room -
        ;     trap ring.waitRoom(length), then jmp again
        lea   ebx, [eax + skip + need]
        lock cmpxchg [reserved], ebx ; i32.atomic.rmw.cmpxchg: the room is this writer's
        jnz   again
        ; skip: mov dword [data + (w & mask)], 0xFFFFFFFF     i32.atomic.store
        ; at = data + ((w + skip) & mask)
        ; the body: mov [at + 4 + k], ...                     i32.store, plain
        mov   eax, length
        xchg  [at], eax              ; i32.atomic.rmw.xchg: published, after the body
        mov   eax, [bellSleeps]      ; i32.atomic.load
        test  eax, eax
        jnz   .wake                  ; trap: ring.wakeReader()
```

Why each step is what it is:

- **A compare-exchange, not `xadd`.** The room check and the wrap depend on where the record would start, so the reservation must succeed only if the cursor is still the one checked; an `xadd` would reserve before it knew it fits, past the reader or across the end.
- **The read count loaded first.** Both counts only grow: the read count loaded before the cursor is never past it, and the room it gives is never more than there is when the compare-exchange succeeds.
- **The body plain, the length last by `xchg`.** The reader's atomic load that finds the length synchronizes with it, so it sees the whole body; the `xchg` also makes the store-then-load of the sleepers count a Dekker pair (a `mov` store could miss a reader that counted itself and found the length still 0). The ordering gate's mutant that publishes the length first is killed: the reader meets records whose body is not there.
- **Zeroed by the reader.** The reader zeroes every byte it consumed, then frees them by a sequentially consistent store of its count; a writer's atomic load of that count sees the zeros, so the room it reserves holds zeros and a later lap's length word reads 0 until its writer publishes, wherever the old records lay. The mutant that leaves them is killed at the first place, past the first lap, where the reader meets the writers' front: the length word there is an old record's word (the gate's record bodies keep below bit 30, so none reads as a wrap or an abandoned record), read as a record and found wrong; the gate fails a race that met the front at fewer than 100 places past its fourth lap.
- **Waits through the host.** A guest never blocks itself: no room is a trap to `waitRoom(length, timeoutMs)`, which sleeps on the ring's room count until the reader frees room (serving the thread's servers, `CannotWait` where the thread may not block, `RingClosed` once closed) and answers whether there is room - it reserves nothing, the guest tries again. A publish that finds the reader counted asleep traps to `wakeReader()`, which rings its doorbell.

A JS writer does the same through `reserve(length)` (the body's offset in `ring.bytes`, or -1 for no room now; `RingClosed` once closed), `commit()`, or `abandon()`, which publishes the room given up so the reader skips it - its room cannot go back, as writers after it reserved past it; `reservedCount()` is the cursor at its record's head, its place in the order. `write(record)`, `writeWaiting(record, timeoutMs)` and `writeWaitingAsync` copy a record in. They read its bytes as they copy them, after any wait for room, and make no copy first: the record is the caller's to keep until the call returns or settles. A copy that throws - the record's buffer transferred or detached meanwhile, a value that throws - gives up the room it reserved (`abandon`) before the error goes on, so the reader goes past it. One reservation an opening at a time.

The reader: `drainAt(take, most)` hands each record ready, in reservation order, as the ring's bytes, its offset and its length, valid until `take` returns, then zeroes and frees it; it stops at the first record reserved and not yet published, so a later record waits behind an earlier one. `drain(take, most)` hands a view. `readCount()` inside `take` is the record's place. `wait(timeoutMs)` blocks until a record is ready or the ring closed - counted asleep before it looks, so a publish after its look wakes it - and `waitAsync` is the same on the event loop. `close()` ends it for both sides as a ring's close does; `held()` is the bytes reserved and not yet freed.

A writer stopped between its reservation and its publish holds the reader at its record for good: nothing names the record's extent before its length. `stalled()` says the reader is held so - bytes reserved, the next not published. A guest thread that may be stopped there is one whose process ends with it.

## Verification

- [`src/words.test.js`](../src/words.test.js): every operation against a sequential model, in JS and in the guest's wasm, 20 000 random steps; the lock's states, a taker asleep on it serving the thread's servers, a guest's uncontended section of 100 000 takes making no host call, a guest's release waking through its trap; the ring's order across JS and guest writers through many wraps with every byte read zeroed, a record not published holding the reader, a record given up, bodies at 8, refusals, room waits, the close, a reader woken through the guest's trap, its layout.
- [`src/words.itest.js`](../src/words.itest.js), each thread a worker: four writers (two guests in wasm, two in JS) and one reader through a ring of 2 KiB, 80 000 records each read once, whole, in its writer's order and at the place it was reserved, no wait of the reader ended by its deadline with a record ready, the guests' room and wake traps both met; four takers of the lock (two guests, two hosts) incrementing a plain word, none lost, the guests calling the host for a held lock and to wake a sleeper; four threads racing `or`, `and`, compare-exchange counts and `xchg` tickets against what a sequential model allows.
- The ordering gate (`npm run test:integration`, `npm run test:ordering`, `npm run test:browser`): guests and a JS writer racing a reader that looks again at once, every record checked from its last word; its matched control, guests publishing each length before its body, tears on any machine, and the two mutants (the length published first, the bytes not zeroed) are killed.
- The speed gate (`npm run test:bench`): `words lock uncontended`, `words lock contended, 2 threads` and `writers ring 3 writers 32 B`, each against what a host wrote before - the same three-state lock by hand, and a ring of one writer each write of which takes such a lock.
