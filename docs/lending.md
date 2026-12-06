# Lending - a range read later in place

[Home](../README.md) · [Ring](ring.md) · [Frames](frames.md) · [Bell](bell.md)

One thread lends a range of the one memory to another, which reads it later where it lies - a graphics worker copying it to the GPU - in place of a copy made at once. Until it is read the bytes must stay as they were at the lend, so before the lender lets anything write the range again it claims it:

| The borrower | The claim |
| --- | --- |
| has not begun | copies the bytes into a stash both sides see and points the lend there; the lender writes at once |
| is reading | waits until the read is done, serving what the thread serves meanwhile ([`whileWaiting`](bell.md#serving-while-waiting)); past its limit it throws `LendTimedOut`, counted, and the range must not be written |
| is done | nothing |

So neither side waits on the other for longer than a read, and never on a lend not yet sent: a lend's room in the stash is taken when it is lent.

## Example

```js
// The host takes the range from its arena (or a keeper's reservation), in the one memory.
const bytes = lendingBytes({ slots: 4096, stash: 16 << 20 });
const lending = createLendingMemory({ memory: arena.memory, at: arena.take(bytes, 64),
    slots: 4096, stash: 16 << 20 });

// the lender's thread: guest memory at `base`, or a frame space ({ space })
const lender = openLender(lending, { base }, { identity });   // this thread's: identities.join()
const slot = lender.lend(address, length);      // -1: refused, counted - copy instead
if (slot >= 0) send({ slot, address, length });
// ... later, before anything here lets the program write there again:
lender.claim(address, length);

// the borrower's thread
const borrower = openBorrower(lending, { base }, { identity });
const use = (bytes, offset, length, at)=>queue.writeBuffer(buffer, at, bytes, offset, length);
borrower.borrow(slot, use);                     // in place or from the stash, then done
```

## How it is built

Everything lies in one range of the one memory, inside its budget: a head of counts, the lends' slots, and the stash, plain bytes. `lendingBytes({ slots, stash })` says how long. A host sizes the stash as the most bytes it wants out at once and still claimable without a copy at the lend: a lend that finds no room, or no slot, is refused (`-1`, counted in `figures().refused`) and the caller copies.

The lends are a ring of `slots` in lend order, as the stash's rooms are. The lender takes the next slot and the stash room after the last (whole: a room that would run past the stash's end starts it again, the tail skipped). The stash keeps no counts of its own: the lender, its one writer, knows where its next room goes, and the oldest lend still out says where the rooms in use begin. The lender gives back, at its next lend, the lends done before every one still out, in lend order - one store of the tail for all it passes, no lock. A lend done before an earlier one is given back with it, so one lend held out long holds everything lent after it. `figures()` counts a lend done as given back at once.

| Call | What it does |
| --- | --- |
| `lend(address, length)` | A slot, its stash room taken; a range of a frame space pinned. -1 and counted where no slot, no room or no pin. Makes nothing. |
| `claim(address, length)` | Every lend the range overlaps made safe to write over (the table above). O(1) with nothing out, O(lends out) at most. Makes nothing. |
| `settled(slot)` | The lender's: whether the borrower is finished with the lend (read and done, or given back). One load: no claim, no copy, nothing waited for - what a lender asks before each write it would otherwise claim for. |
| `begin(slot)` | Where the bytes lie: an offset of the memory in the stash, whole; `IN_PLACE`, where they were lent; -1, counted, where the lend is not there. |
| `done(slot)` | The lend read; a claim waiting on it woken; what is done given back. |
| `borrow(slot, use)` | `begin`, `use(bytes, offset, length, at)` for each piece - one, but for a frame space whose pages do not follow one another - then `done`. `use` made once makes the borrow make nothing. |
| `gone(id)` | The lender's or the borrower's identity said gone (below); `identities.gone(id)` runs it. |
| `close()` | The side ends of its own, never refusing (below). |
| `figures()` | Lends out (`outstanding`), `lent`, `refused`, `stashed`, claims that `waited`, waits past their limit (`timedOut`), begins of lends not there (`lostBegins`), lends `withdrawn` by a close, `stashFree`. A lend never claimed nor done shows as out. |

A slot's state moves LENT -> READING -> DONE on the borrower's side, or LENT -> STASHED -> READING_STASHED -> DONE when the lender claims first; one compareExchange on each side decides which.

## Order of accesses

- A borrower that finds a lend stashed reads whole bytes: the lender copies them into the stash first, then moves the state by its compareExchange, a store-release at least; the borrower moves it by its own, a load-acquire at least, before it reads the stash.
- A lender that finds a lend done may write the range: the borrower reads before it stores DONE, a store-release; the lender loads DONE, a load-acquire, before it lets anything write.
- A stash room is not reused under a read: the lender takes room only past the room of the oldest lend it has not given back, and gives one back only once it and every lend before it are done.

The ordering gate ([`src/ordering.cases.fixture.js`](../src/ordering.cases.fixture.js)) races a lender, claiming each lend at once and writing the next over it, against a borrower, and fails on a lend handed on torn.

## A frame space

With `{ space }` (an [`openFrames`](frames.md) opening) the addresses are the space's: a range is pinned at the lend - its frames are never evicted while lent - and let go of once stashed, or once done (by the lender, as it lends or claims next). Read in place, it is handed on one piece a run of pages that follow one another (`frames.where`, `frames.runEnd`). Plain memory (`{ base }`) pins nothing. One lender, the source its modifier. A range ends at 2^53 at most - a space reaches 64 GiB - kept in a slot's two words (low and high: one store more at the lend); a length is at most the stash, under 4 GiB.

## A thread that ends

Whoever owns a thread that ended says it gone, as for the [frames and the pages](lifecycle.md):

Each side is opened with its thread's identity (`openLender(lending, source, { identity })`, `openBorrower(lending, source, { identity })`); every call checks its fence first ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)). One opening holds a side: opening a second lender (or borrower) while the first's identity is live, or fenced with its repairs to come, throws; once the first is said gone (`identities.gone(id)` to the end), the next opening takes the side. Both sides' identities are of one table, the run's: an id of no place of that table is read as held, and one of another table at a place this one has cannot be told from its own, so a lending opened from two tables is a misuse no check catches.

- The borrower gone: fenced, every lend done, so no claim waits on a read that will not end.
- The lender gone: fenced, its stash copy waited out (bounded), every lend not being read done; one being read when the borrower is done with it.

Then the next lender's first lend gives the slots and the stash back. A zombie lender still inside its last lend after its `gone` may move the tail behind the next lender's: the lends between are done, and the next lend gives them back again. A pin the lender took and had not recorded is the frames' to report (`pinsAtGone`), as every pin a thread ends with. [`src/lending.test.js`](../src/lending.test.js) stops each side after every change it makes to the memory - a lend, one across the stash's end, a claim, a begin, a borrow, a sweep - says it gone, and checks that the slots and the stash are whole and lend on.

## A side that closes

A side that ends while its thread goes on (a Direct3D root that ends) closes, and `close()` never refuses:

| A lend still out | The lender's close |
| --- | --- |
| not begun | withdrawn, no copy: nobody will read it; a borrower's `begin` finds it lost. Counted in `figures().withdrawn` |
| being read | waited out until the borrower marks it done, serving meanwhile ([`whileWaiting`](bell.md#serving-while-waiting)); taken back at once where the borrower's thread is said gone (a terminated worker) or there is none |
| done | nothing |

Then every pin is let go of, what is done given back, the side's repair taken off its identity's table - no repair touches the range after it went back to its memory's owner - and the side given up for the next lender. The caller may reuse what it lent once `close` returns. A borrower's close marks the lends it is reading done and gives its side up; lends not begun stay lent for the next borrower. Calls after a close throw.

## Measured

`scripts/bench-lending.mjs` runs the cycle bottlify's core measures its own lending by: one thread, 200 000 cycles after a warm-up pass of each mode, each lending 64 KiB at `(i & 31) * 64 KiB` over 4 MiB, one lend out at a time. Node.js 22 on a 4-core x86 VM, 3 runs each, the medians of 6 runs in both orders, against 1.3.0: in place (a lend, a borrow reading byte 0, a claim once done) 146 to 197 ns, against 433 to 761; with a stash (a lend, a claim before the read copying 64 KiB, the borrow) 1928 to 2439 ns, against 2493 to 3046. On Node.js 24, the address in two words (1.4), 6 runs of 3 interleaved with the tree just before it: in place 157 to 254 ns (one run under load; the rest 157 to 174), against 153 to 176.
