# Seqlock - a block one thread writes and any thread reads whole

[Home](../README.md) · [Table](table.md) · [Bell](bell.md)

A seqlock is a block of 32-bit words that one thread writes and any thread copies whole, with no lock: a reader never holds the writer up, and the writer holds a reader up only for its own write, a few stores. A thread that may not block - an AudioWorklet, a page's own thread - reads it too, with `tryRead`. Use it where several words must be seen together: a voice's format (rate, channels, bits, gain, its buffer's place and length) that an engine thread rebuilds while an audio thread mixes from it. A single word needs none of this: `Atomics.load` reads it whole, and a `compareExchange` settles two threads' changes of it (a play cursor both sides move, a playing flag either side clears).

## Example

```js
// engine.worker.js
import { createSeqlockMemory, openSeqlock } from '@bottlify/cellar';
const memory = createSeqlockMemory({ words: 8 }); // or { words, memory, at }: seqlockBytes
postMessage({ format: memory });
const format = openSeqlock(memory);
format.write([rate, channels, bits, gain, base, length]);
```

```js
// audio worklet - never blocks
const format = openSeqlock(data.format);
const words = new Int32Array(format.words);
let seen = -1;
process(){
    if (format.generation() !== seen)
    {
        const read = format.tryRead(words);
        if (read >= 0)
        {
            seen = read;              // a whole copy; rebuild what follows from it
        }                             // -1: a write under way, keep the last copy
    }
}
```

## API

`seqlockBytes({ words })` is the bytes it takes where it is [placed](api.md#placing-a-primitive): a head of four words, then the block, to a line of 64 bytes. `createSeqlockMemory({ words, memory, at })` makes it, every word 0 at generation 0, and answers `{ buffer, at }`, a plain value to post. `openSeqlock(memory)` opens it on any thread; memory with no seqlock (its layout word and length are in its head) is refused with `WrongLayout` (a `RangeError`).

- `generation()`: one load, unsigned - even (twice the writes done) or odd while a write is under way. What a reader compares with the generation it last copied, to know the block changed.
- `tryRead(into)`: copies the block into `into` (an `Int32Array` or an array, at least `words` long) without blocking: the even generation of the copy, or -1 where a write was under way at each of its few looks - `into` is then no whole copy.
- `read(into, timeoutMs)`: the same, sleeping on the generation while a write is under way, for a thread that may block (`CannotWait` elsewhere). Past `timeoutMs` (`GONE_BOUND_MS`, 1 s, by default) it throws `WriteUnderWay`.
- `write(from, index)`: stores `from` from word `index` (0 by default) as one write: the generation after it. `begin()`, `store(index, value)` and `end()` are the same in parts, for a writer that computes the words as it goes; `end` answers the generation.
- `takeOver(from)`: rewrites the whole block as the writer now - see below.
- `layout`: where a guest finds the words, as bytes of the memory - see below.

## One writer

One writer is the contract, and it is enforced: a write begins by a compare-exchange from an even generation, so a write begun while another is under way - from another thread, another opening or the same one - throws, rather than mix its stores into the other's. Writers on several threads one after another each write whole; ordering them is theirs.

`begin(expected)` begins a write only where the generation is still `expected`, an even one read before (`generation()`, or what `tryRead` or `read` answered): the same compare-exchange, from that generation to the odd one after it. It answers `true` and the write is begun, or `false` where any write began since - done, under way, or another writer's begin racing this one - with nothing changed. A read, a change made of what it read, and a write of it that never overwrites a write between: writers on several threads race this way, each reading again until its begin wins, and no reader ever sees a torn block. Plain `begin()` is the same from the generation now, and answers `true`; its `false`, a write under way, is the one-writer contract broken, and it throws.

## A writer stopped inside a write

A writer that stops between `begin` and `end` - its thread ended, or was not run - leaves the generation odd, and no copy is whole until the block is written again. A read never waits for ever for it: `tryRead` answers -1, `read` throws `WriteUnderWay` at its deadline. A host that knows the writer stopped (its thread said gone) calls `takeOver(from)`: it moves the generation on to an odd number the stopped writer does not hold, rewrites every word, and ends the write, waking the reads asleep on it. The stopped writer's `end`, if its thread runs again, is refused; its stores between cannot be stopped - no fence stops a plain store - so a host takes over only once the thread is known stopped, as with every repair in Cellar ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)).

## A guest's read

Code that is not JS - a translator's guest code reading a clock a host thread writes - reads the block by its bytes, with no opening. `layout` gives them, frozen, as bytes of the memory the seqlock lies in; they are a contract, fixed for this layout:

| `layout.` | Bytes | What |
| --- | --- | --- |
| `generation` | `at + 8` | the generation word: even, twice the writes done; odd while a write is under way |
| `words` | `at + 16` | the block's first word; word `i` at `words + 4 * i` |
| `count` | | the block's length in words |

A guest reads it so, bracketing the copy between two loads of the generation, as `tryRead` does:

```nasm
again:  mov   eax, [generation]      ; i32.atomic.load
        test  eax, 1
        jnz   .busy                  ; a write under way: try again a few times, or keep the last copy
        mov   ecx, [words + 4 * i]   ; i32.atomic.load, for each word i, into the guest's copy
        ...
        cmp   eax, [generation]      ; i32.atomic.load
        jne   again                  ; a write began between: the copy may be torn
        ; eax: the even generation of a whole copy
```

Each `mov` of these words is an `i32.atomic.load` in the WebAssembly the translator emits ([Words](words.md#the-memory-model-both-sides)): a plain `i32.load` may be moved past the second load of the generation, for the reason given below. A guest never writes the block - the writer is a host thread, one at a time - and never sleeps on it: a guest that must wait calls its host. The gate reads by `layout` alone on one of its reader threads ([`src/seqlock-guest.fixture.js`](../src/seqlock-guest.fixture.js)): a guest's read without the second load of the generation fails it on copies of two writes.

## Memory ordering

A write moves the generation odd, stores its words and moves it even; a read loads the generation, copies the words and loads it again, and the copy is whole where the two loads are the same even number. Every access is an `Atomics` one - the words too - so all are sequentially consistent: in the one order every thread agrees on, a copy whose loads agree lies between two points with no write begun between them. The words are not read with plain loads: JavaScript has no fence, and a JIT may move a plain load past the second load of the generation, where C++ puts an acquire fence; an atomic load of an aligned word costs a plain one on x86. [`src/seqlock.itest.js`](../src/seqlock.itest.js) runs a writer and three readers on four threads by seeds and fails on a copy with words of two writes, and on readers that saw fewer than 5000 writes.

## Measured

`seqlock read 16 words` in [`scripts/bench-workloads.mjs`](../scripts/bench-workloads.mjs): a copy of a 16-word block with no write under way, against a lock taken and given (one compare-exchange and one store) around the same 16 atomic loads where the tree has no seqlock (the reference).
