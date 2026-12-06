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

Everything lies in one range of the one memory, inside its budget: a head of counts, the lends' slots, and the stash - a [ring of bytes](ring.md#bytes-a-stream-with-no-records) placed in the range. `lendingBytes({ slots, stash })` says how long. A host sizes the stash as the most bytes it wants out at once and still claimable without a copy at the lend: a lend that finds no room, or no slot, is refused (`-1`, counted in `figures().refused`) and the caller copies.

The lends are a ring of `slots` in lend order, as the stash's rooms are. The lender takes the next slot and the stash room after the last (whole: a room that would run past the stash's end starts it again, the tail skipped). The borrower, as each lend is done, gives back the slots and rooms of the lends done before every one still out, in lend order - the stash ring's `consume`. A lend done before an earlier one is given back with it, so one lend held out long holds everything lent after it: the order is the ring's own, and no second ring or free list was needed.

| Call | What it does |
| --- | --- |
| `lend(address, length)` | A slot, its stash room taken; a range of a frame space pinned. -1 and counted where no slot, no room or no pin. Makes nothing. |
| `claim(address, length)` | Every lend the range overlaps made safe to write over (the table above). O(1) with nothing out, O(lends out) at most. Makes nothing. |
| `begin(slot)` | Where the bytes lie: an offset of the memory in the stash, whole; `IN_PLACE`, where they were lent; -1, counted, where the lend is not there. |
| `done(slot)` | The lend read; a claim waiting on it woken; what is done given back. |
| `borrow(slot, use)` | `begin`, `use(bytes, offset, length, at)` for each piece - one, but for a frame space whose pages do not follow one another - then `done`. `use` made once makes the borrow make nothing. |
| `gone(id)` | The lender's or the borrower's identity said gone (below); `identities.gone(id)` runs it. |
| `figures()` | Lends out, lent, refused, stashed, claims waited, waits past their limit, begins of lends not there, stash free. A lend never claimed nor done shows as out. |

A slot's state moves LENT -> READING -> DONE on the borrower's side, or LENT -> STASHED -> READING_STASHED -> DONE when the lender claims first; one compareExchange on each side decides which.

## Order of accesses

- A borrower that finds a lend stashed reads whole bytes: the lender copies them into the stash first, then moves the state by its compareExchange, a store-release at least; the borrower moves it by its own, a load-acquire at least, before it reads the stash.
- A lender that finds a lend done may write the range: the borrower reads before it stores DONE, a store-release; the lender loads DONE, a load-acquire, before it lets anything write.
- A stash room is not reused under a read: it is given back only after its lend is done, and the lender takes room only past what the ring says was given back.

The ordering gate ([`src/ordering.cases.fixture.js`](../src/ordering.cases.fixture.js)) races a lender, claiming each lend at once and writing the next over it, against a borrower, and fails on a lend handed on torn.

## A frame space

With `{ space }` (an [`openFrames`](frames.md) opening) the addresses are the space's: a range is pinned at the lend - its frames are never evicted while lent - and let go of once stashed, or once done (by the lender, as it lends or claims next). Read in place, it is handed on one piece a run of pages that follow one another (`frames.where`, `frames.runEnd`). Plain memory (`{ base }`) pins nothing. One lender, the source its modifier.

## A thread that ends

Whoever owns a thread that ended says it gone, as for the [frames and the pages](lifecycle.md):

Each side is opened with its thread's identity (`openLender(lending, source, { identity })`, `openBorrower(lending, source, { identity })`); every call checks its fence first ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)). One opening holds a side: opening a second lender (or borrower) while the first's identity is live, or fenced with its repairs to come, throws; once the first is said gone (`identities.gone(id)` to the end), the next opening takes the side. Both sides' identities are of one table, the run's: an id of no place of that table is read as held, and one of another table at a place this one has cannot be told from its own, so a lending opened from two tables is a misuse no check catches.

- The borrower gone: fenced, its sweep waited out (bounded), every lend done, so no claim waits on a read that will not end; the sweep taken up where it is.
- The lender gone: fenced, its stash copy waited out (bounded), every lend not being read done; one being read when the borrower is done with it. With nothing out, stash it committed and never counted in a lend is given back too; otherwise the next lend gives it back.

Then the slots and the stash are given back as they are. A pin the lender took and had not recorded is the frames' to report (`pinsAtGone`), as every pin a thread ends with. [`src/lending.test.js`](../src/lending.test.js) stops each side after every change it makes to the memory - a lend, one across the stash's end, a claim, a begin, a borrow, a sweep - says it gone, and checks that the slots and the stash are whole and lend on.

## Measured

`scripts/bench-lending.mjs`, one thread, 3 runs, medians, Node.js 22 on a 4-core x86 VM: a lend, its borrow in place and a claim that finds it done, 461 ns; a claim that overlaps nothing, 20 ns with no lend out, 24 ns with one, 473 ns with 64; a claim that stashes 64 KiB, 3.8 µs, and 1 MiB, 52 µs.
