# Lending - a range read later in place

[Home](../README.md) · [Ring](ring.md) · [Frames](frames.md) · [Bell](bell.md)

One thread lends a range of the one memory to another, which reads it later where it lies - a graphics worker copying it to the GPU - in place of a copy made at once. Until it is read the bytes must stay as they were at the lend, so before the lender lets anything write the range again it claims it:

| The borrower | The claim |
| --- | --- |
| has not begun | takes a room of a stash both sides see, copies the bytes there and points the lend at it; the lender writes at once |
| is reading | waits until the read is done, serving what the thread serves meanwhile ([`whileWaiting`](bell.md#serving-while-waiting)); past its limit it throws `LendTimedOut`, counted, and the range must not be written; on a thread that may not block (a page's own) it throws `CannotWait` at once, and the range must not be written either. With `wait: false` it waits for nothing and answers the lend as still reading the range ([below](#a-claim-that-does-not-wait)) |
| is done | nothing |

A lend takes no room: most lends are read and never claimed, so the stash bounds the bytes claimed and not yet read, never the lends out or a lend's length (up to 2^31 - 1). Where a claim's copy finds no room - the stash full of copies not yet read, or a lend longer than the stash - the claim waits for the read as for one being read, counted in `figures().roomless`; before such a wait it calls the lender's `beforeWait`, so the caller sends its unsent batch first - the lend waited on among it, as a lender never waits for a lend it has not sent. On a thread that may not block, a claim that would wait throws `CannotWait` before `beforeWait` (no wait follows, so nothing needs sending), and the range must not be written.

Why the stash and not more of the run's memory: the stash already is a range of the one memory, placed by the host inside the run's budget and counted there; a copy needs a room only from its claim to its read, so the bytes it must hold are those the borrower is behind by, which the host sizes it for. Rooms taken from the run's pages at a claim would be a second store of rooms, each to be given back by a side said gone's repair, for bytes the host can count into the stash instead. A claim that finds none says so (`roomless`) and waits, never copies elsewhere. `scripts/bench-workloads.mjs`'s `lend past the stash` (a frame of 256 lends of 8 KiB, 2 MiB out past a stash of 1 MiB, one in 16 claimed before it is read, then every lend read): 0.25 to 0.26 ms a frame, against 1.25 to 1.26 ms when each lend took its room at the lend and half were refused and copied (three runs each, medians of 5, Node 24, a shared VM); the one-lend cycle (`scripts/bench-lending.mjs`) level with it, in place 284 to 297 ns against 302 to 334, with a stash 6314 to 6520 against 6419 to 6676.

## Example

```js
// The host takes the range from its arena (or a keeper's reservation), in the one memory.
const bytes = lendingBytes({ slots: 4096, stash: 16 << 20 });
const lending = createLendingMemory({ memory: arena.memory, at: arena.take(bytes, 64),
    slots: 4096, stash: 16 << 20 });

// the lender's thread: guest memory at `base`, or a frame space ({ space })
const lender = openLender(lending, { base }, { identity,      // this thread's: identities.join()
    beforeWait: ()=>flush() });                 // sends the batch before a claim waits on it
const lend = lender.lend(address, length);      // -1: no slot or no pin, counted - copy instead
if (lend >= 0) send({ lend, address, length });
// ... later, before anything here lets the program write there again:
lender.claim(address, length);
// or, where the writer may write elsewhere instead of waiting for a read:
if (lender.claim(address, length, { wait: false }) > 0) writeElsewhere();

// the borrower's thread
const borrower = openBorrower(lending, { base }, { identity });
const use = (bytes, offset, length, at)=>queue.writeBuffer(buffer, at, bytes, offset, length);
borrower.borrow(lend, use);                     // in place or from the stash, then done
```

## How it is built

Everything lies in one range of the one memory, inside its budget - a `WebAssembly.Memory` or a `SharedArrayBuffer`, as every primitive is placed: a head of counts, the lends' slots, a bit a slot for those in use, the stash's lists and the stash, plain bytes. `lendingBytes({ slots, stash })` says how long. A host sizes the stash as the most bytes it wants claimed and not yet read at once - copies a claim makes before the borrower reads them; beyond it a claim waits for the read. A lend that finds no slot is refused (`-1`, counted in `figures().refused`) and the caller copies.

A lend takes any free slot; a claim takes a room of the stash for its copy: the stash is a power of two from 4 KiB to 1 GiB, its rooms taken in grains of 512 bytes from lists of free rooms by size ([`buddy.js`](../src/buddy.js)). A lend done frees its slot whatever lends before it are still out, so a lend a borrower never reads holds its own slot, nothing else. A slot keeps its room once its copy is read, idle, for the next claim in the slot that fits it, so a claim in the steady state makes no change to the stash's lists; every idle room - any slot's but a lend's stashed, its copy there or being read from there - goes back to the lists where a claim finds none. That walk of the slots runs only where a room went idle since the last one: a copy no longer read (any side counts each lend it moves from stashed to done, one word) or a room the lender took for a copy whose lend the borrower began first; so a claim that finds no room again and again walks nothing (4 096 slots, a claim with `wait: false` finding no room: about 0.3 us against 38.7 us walking every slot each time, three runs each, medians of 5, Node 24; `figures().idleWalks` counts the walks). The lender, the one that takes and gives slots and rooms, gives back what is done a few slots at each lend (the next lend goes in the first slot it finds done), and all of it where a lend finds no slot. `figures()` counts a lend done as given back at once, and `stashFree` is the stash less the rooms copies are read from.

What `lend` answers names the lend: its slot and its number there, the slot's own count of the lends made in it (29 bits), so an answer stays its lend's for 2^29 lends of its slot however many slots there are. It is a safe integer below 2^49, not an int32: a host keeps it in a number or a `Float64Array`. A slot taken again by a later lend is not the earlier lend's, so a `begin`, `done`, `settled` or `withdraw` of the earlier finds it gone, never the later one. A lend not read that will not be - its range lent again or freed - is withdrawn by the lender: `withdraw(lend)`, counted as dropped, not as read, its slot and room given back and its pin let go of at once.

| Call | What it does |
| --- | --- |
| `lend(address, length, { bytes, pieces })` | A slot, no room; a range of a frame space pinned. The length up to 2^31 - 1, whatever the stash. What names the lend (an integer of 0 or more, below 2^49), or -1 and counted where no slot or no pin. With `bytes` (a `Uint8Array` of `length`, the stash at most, `address` 0): bytes in no memory the lending reaches, a thread's own, copied into a room at the lend and the lend stashed from its start - nothing of a range lent, pinned or claimed, -1 and counted where the stash has no room for them; what a [link](link.md#bytes-by-where-they-lie) lends private bytes by. With `pieces: true`, a claim whose copy no one room holds, every idle room given back and still none, takes its room as pieces (below), one lend all the same. Makes nothing. |
| `claim(address, length, { wait })` | Every lend the range overlaps made safe to write over (the table above; one whose copy finds no room is waited for as one being read, `beforeWait` called first, `LendTimedOut` past the limit). With `wait: false`, nothing waited for (below). Answers how many lends still read the range in place: 0 for a claim that waits. It looks only at the lends that can reach into the range: the lender indexes each lend at the size of its length's class c, in the bucket of 2^(c + 1) addresses it starts in, so one reaching into the range starts in the range's buckets of its class or the one before; a claim looks at those for each class in use, or at the class's lends where they are fewer. Makes nothing. |
| `settled(lend)` | The lender's: whether the borrower is finished with the lend (read and done, withdrawn, or given back). One load: no claim, no copy, nothing waited for - what a lender asks before each write it would otherwise claim for. |
| `begin(lend)` | Where the bytes lie: an offset of the memory in the stash, whole; `IN_PLACE`, where they were lent; `IN_PIECES`, in pieces of the stash; -1, counted, where the lend is not there. |
| `done(lend)` | The lend read; a claim waiting on it woken; its slot and room the lender's to give back, whatever lends before it are still out. |
| `withdraw(lend)` | The lender's: a lend not being read taken back, counted in `figures().dropped`; a `begin` of it after finds it lost. False where it is being read or done. |
| `borrow(lend, use)` | `begin`, `use(bytes, offset, length, at)` for each piece, in order - one, but for a frame space whose pages do not follow one another, or a lend stashed in pieces - then `done`. `use` made once makes the borrow make nothing. |
| `copyInto(lend, target, offset)` | The lend's bytes copied into `target` from `offset`, whole and in order however they lie - in place, stashed, in pieces - then done: for a reader that takes one buffer. False where it is not lent. |
| `gone(id)` | The lender's or the borrower's identity said gone (below); `identities.gone(id)` runs it. |
| `close({ leave })` | The side ends of its own, never refusing but for a lender's on a thread that may not block with a lend being read in place (below). A lender's `leave: true` gives the side up and nothing more, every lend left for its borrower: for a lender of `bytes` alone, whose lends lie in the stash - a link's last records, still to be read; the next lender gives back what is done. |
| `figures()` | Lends out (`outstanding`), `lent`, `refused`, `stashed`, claims that `waited`, waits past their limit (`timedOut`), begins of lends not there (`lostBegins`), lends `withdrawn` by a close, lends `dropped` by `withdraw`, copies made of pieces (`pieced`), claims whose copy found no room (`roomless`), walks of the slots for idle rooms (`idleWalks`), `stashFree` (the stash less the rooms copies are read from). A lend never claimed nor done shows as out. |

A claim whose copy finds no room waits on the lend's state word as for one being read: `withdraw` called in `beforeWait` takes the lend back with nothing waited for; a borrower said gone while the claim waits marks it done and lets the claim go.

A slot's state moves LENT -> READING -> DONE on the borrower's side, or LENT -> STASHED -> READING_STASHED -> DONE when the lender claims first, or LENT or STASHED -> DONE when the lender withdraws it or the borrower releases it unread (`release`, which also ends a read begun); one compareExchange on each side decides which, on a word that holds the state and the lend's number in its slot.

## Ranges over the lends

Each side answers for a range, not only for a lend. Both find the lends through one index of lends by where they start, the one a claim always walked: a lend of length class c (shorter than 2^(c + 1)) is entered once, in the bucket of 2^(c + 1) bytes of addresses it starts in, so a lend that reaches into a range starts in the range's buckets or the one before - two buckets a class at most, whatever the lend's length, never a walk of every lend; a range wider than a class's lends walks that class's list instead. Each side keeps its own, of the lends it knows, on its own thread: the lender those it made (entered as it lends, left as it gives a slot back), the borrower those it was told of. The lender's lend writes no shared word for it, and neither side reads a structure the other changes. Neither trusts an entry past its slot's state word, which holds the lend's number: the lender reads the state and the range of each slot it finds, and the borrower's `begin` is one compare-exchange on the lend's number, so a lend done, withdrawn, ended by a side said gone (its repair moves its state), or a slot lent again to another lend, is found so where it is met.

### The lender: what reads a range in place

| Call | What it does |
| --- | --- |
| `outOver(address, length)` | The lends that read the range where it lies: lent and not begun, or being read in place - not those stashed, which read the stash, nor those done or withdrawn. Empty where nothing reads the range in place. |
| `claim(address, length)` | As above: what it finds over the range stashed, or waited out where being read. |

A host that closes pages of a program's memory to its stores while lends over them are out (so a store waits for the reader instead of changing what it has not read) needs no list of its own: a store into a closed page claims the page (`claim`) and opens it again - after the claim nothing reads it in place - and `outOver` answers whether a page needs closing at all, or may be opened at once. A lend lets its pages go by itself as it is done, in whatever order the reads end; one never read holds its own pages and no other's, until a claim stashes it. The answer is a question asked, not a call made as a lend is done: the done is the borrower's, on its own thread, and the pages are the host's to open on the lender's, so the lender learns it at the next look - the store that traps, or the host's own look at the pages it closed - with nothing kept per page meanwhile. Many lends with a write a page (`scripts/bench-workloads.mjs`'s `lend write per page over 256 lends`: 256 lends of two pages over 2 MiB, all but 11 read, then a write to each page, each asking `outOver` and claiming only where a lend reads the page): 0.39 to 0.68 ms against 1.16 to 2.0 ms by a list of the lends' pages let go of from its oldest and filtered whole at each write, as a host did (two runs each, medians of 5, rough: a machine shared with other work).

### The borrower: a range as its reader sees it

A borrower told of lends ahead of the call that reads them (a recorded call played later in a worker) reads ranges, not lends: what a range holds is, byte by byte, the newest lend over it, else the memory.

| Call | What it does |
| --- | --- |
| `expect(lend)` | A lend of a range, sent and not begun, told: entered in the borrower's index, in the order told; a lend told before in the same slot, not lent now, leaves it. Lent or stashed by a claim, before or as it is told, it is the same lend. False, nothing entered, where it is not lent now, or where this borrower began it already (`begin`, `borrow`, a read): a lend is told before it is read. |
| `over(address, length, into)` | The lends told and not done that cross the range, newest first, begun or not: the caller's array of numbers filled with three a lend - the lend, its address and its length - and their count answered. An array kept from call to call grows to the most lends a range met and then makes nothing, as the reads make nothing (the lends they meet sorted in place); numbers, not an `Int32Array`, since a lend and an address are safe integers past 32 bits. |
| `readInto(address, length, target, offset)` | The range copied into `target`, each byte from the newest lend told that holds it - in place, stashed, or in pieces - else from the memory where it lies (a frame space's through `where`, as a lend's); each byte copied once. Every lend the range reaches is begun. |
| `viewOf(address, length)` | The range where it lies, as `readInto` would copy it: a view of the newest lend over it where that holds all of it as one run (in place, whole in the stash, within one of its pieces), or of the memory where no lend reaches it; else null, and the reader copies. Begins what it reaches, as `readInto` does. |
| `finish()` | Every lend the reads began done: the call that read them is over. `done(lend)` does one, and takes it off the index. |
| `release(lend)` | A lend told that will not be read given back unread, as a borrower said gone leaves its lends: done from whichever state it is out in - lent, stashed by a claim (before or as it is released), or begun by a read not finished - a claim waiting on it woken, its slot, room and pin the lender's to give back as for a lend read, and off the index. False where it was withdrawn, done, or its slot is another lend's now. |

A lend the borrower meets that answers -1 at its begin is dropped from the index there, its bytes the memory's. `expect` reads a slot's range between two loads of its state word, each asked whether it is the lend's number in a state not begun - the one test of a state word against a lend every call of either side makes, never the whole word - so a slot withdrawn or lent again meanwhile is not entered, and a lend a claim stashed meanwhile, its range the same, is. A read of 2 MiB over 128 lends of 3000 bytes told ahead, each over the edge of a page of 4 KiB (`lend read over 128 lends`, the 128 lends included): 0.57 to 0.95 ms by the index, against 131 to 139 ms by lists of the lends walked for each page of 4 KiB and a page covered in part read byte by byte, as a host read before (runs of medians of 5, rough: Node 24.22.3, a shared 4-core VM).

## A lend of pieces

A copy of a few hundred kilobytes (a vertex buffer a frame) finds no one room where the stash has megabytes free in smaller rooms; lends of 64 KiB each, a handshake each, cost a host far more than one (34 frames a second against 9). Lent with `pieces`, such a lend's claim takes the largest room free, as much of the lend as it holds, then the next largest, and so on: as few pieces as the stash's free rooms allow, `MOST_PIECES` (64) at most - past that, or with less free in all, the copy finds no room and the claim waits for the read, nothing kept. Its slot's room is then a grain of its own holding the list - each piece's offset in the stash and the bytes of the lend it holds, in order - and the slot says how many. One lend, one state word, one handshake: a claim copies the range into the pieces in order, a borrower reads them in order (`borrow`, `IN_PIECES` from `begin`) or copies them out into one buffer (`copyInto`). Read in place, it is the range where it was lent, as any lend. The pieces and their list go back to the stash's lists together, the list last, where the slot's room is given back - a lend done, a lend that needs another room in its slot, a side said gone and the next lender: no piece is kept for a lend of one room. `scripts/bench-workloads.mjs`'s `lend 400 KB scattered` (a lend, its claim stashing it, the bytes copied out, in a stash of 4 MiB whose free half lies in rooms of 32 KiB): 57.9 to 69.2 us one lend of pieces, against 55.6 to 64.1 one lend of one room in a stash not cut up and 68.1 to 75.4 seven lends of 64 KiB, three runs each, medians of 5, one thread, Node 24 - the copies of 800 KB are most of each.

## A claim that does not wait

A writer that would wait for a read in place (a buffer written again while the previous draw's bytes are still being copied out) waits because one byte of the memory cannot hold two contents: the reader reads the range where it lies, through a view it already has, so it cannot be pointed elsewhere mid-read, and the writer writes the same addresses. No claim lets both go on in that range. What can go on is a writer that writes other memory - the host gives the program fresh memory for the range, as Windows renames a buffer locked with discard - while the lend keeps the old bytes until its read is done. For that a claim must not wait:

`claim(address, length, { wait: false })` stashes, as any claim, every lend over the range not begun (its copy where a room is had), and answers how many lends still read the range in place - being read, or not begun with no room for its copy - waiting for none of them, calling no `beforeWait`, and refusing nothing on a thread that may not block.

| Answer | What the lender may do |
| --- | --- |
| 0 | write the range: nothing reads it in place |
| more | not write the range where it lies until those reads end; the host that goes on writes elsewhere. `outOver(address, length)` names the lends, `settled(lend)` says when each is done, and a claim that waits waits them out |

What is guaranteed: a borrower reads every lend's bytes as they were at its lend, so long as the lender writes no range a claim answered more than 0 for, until it is answered 0 or `outOver` is empty; the lends left keep their slot (and, in a frame space, their pin) until done, as every lend does. In a frame space the host writes elsewhere by renaming the range: [`frames.detach(from, length, to)`](frames.md#detach) gives the program fresh frames there while the pages the lends pin go, with their pins, to frames of `to`; a lend of a frame space reads where its pin went (the frames' epoch as it pinned, kept in its slot), and lets the pins go there as it is done, which gives the old pages back. A claim that answers more than 0 and a detach of the range are the whole no-wait path.

## Order of accesses

- A borrower that finds a lend stashed reads whole bytes: the lender copies them into the stash first, then moves the state by its compareExchange, a store-release at least; the borrower moves it by its own, a load-acquire at least, before it reads the stash.
- A lender that finds a lend done may write the range: the borrower reads before it stores DONE, a store-release; the lender loads DONE, a load-acquire, before it lets anything write.
- A stash room is not reused under a read: the borrower reads a slot's room only after its compareExchange from STASHED, which follows the lender's copy; the lender takes a room for a copy, or gives one back, only from a slot neither STASHED nor READING_STASHED - a lend lent, being read in place or done, whose room nobody reads. A borrower that begins between the claim's copy and its compareExchange reads in place, and the room stays idle in the slot.

The ordering gate ([`src/ordering.cases.fixture.js`](../src/ordering.cases.fixture.js)) races a lender, claiming each lend at once and writing the next over it, against a borrower, and fails on a lend handed on torn.

## A frame space

With `{ space }` (an [`openFrames`](frames.md) opening) the addresses are the space's: a range is pinned at the lend - its frames are never evicted while lent, and its slot keeps the frames' epoch read after the pin, so a [detach](frames.md#detach) since is read through - and let go of once stashed, or once done (by the lender, as it lends or claims next). Read in place, it is handed on one piece a run of pages that follow one another (`frames.where`, `frames.runEnd`). Plain memory (`{ base }`) pins nothing. One lender, the source its modifier. A range ends at 2^53 at most - a space reaches 64 GiB - kept in a slot's two words (low and high: one store more at the lend); a length is at most the stash, under 4 GiB.

## A thread that ends

Whoever owns a thread that ended says it gone, as for the [frames and the pages](lifecycle.md):

Each side is opened with its thread's identity (`openLender(lending, source, { identity })`, `openBorrower(lending, source, { identity })`), or with none (`identity: undefined`): such a side is its opening's for the lending's life, as a link's side of no identity is - nobody can say it gone, so no repair runs and none is needed. With one, every call checks its fence first ([Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)). One opening holds a side: opening a second lender (or borrower) while the first's identity is live, or fenced with its repairs to come, throws; once the first is said gone (`identities.gone(id)` to the end), the next opening takes the side. Both sides' identities are of one table, the run's: an id of no place of that table is read as held, and one of another table at a place this one has cannot be told from its own, so a lending opened from two tables is a misuse no check catches.

- The borrower gone: fenced, every lend done, so no claim waits on a read that will not end.
- The lender gone: fenced, a call it was inside waited out (bounded), every lend not being read done; one being read when the borrower is done with it.

Then the next lender gives back what is done; on taking the side it marks done what the one gone left lent, and makes the stash's lists again from the slots - the one record of which rooms are taken - since the one gone may have stopped anywhere: inside a change of the lists, between a room placed and its record in the slot, or between a record cleared and its room given back. Only a copy being read keeps its room, placed where it lies (`buddy.placeAt`); every other room is free again, so no room is lost to a lender gone. A lend the lender died making before it stored its state is none: its slot, free or done with its bit set, is given back as one. A lender says itself inside a call that writes (a lend, a withdraw, a close, a claim from its first store) in its side's end ([`openEnd`](../src/identity.js)) before it looks at its fence, and a gone of it, or the next lender taking the side, waits that call out, a bounded time: a zombie inside its last lend stores nothing into a slot the next lender took, unless it is not run for longer than the bound ([Lifecycle](lifecycle.md)). The borrower says itself inside nowhere: each change it makes is one compareExchange from the word it read, on the lend's own number, so one a zombie makes after the repair changes nothing. A pin the lender took and had not recorded is the frames' to report (`pinsAtGone`), as every pin a thread ends with. [`src/lending.test.js`](../src/lending.test.js) stops each side after every change it makes to the memory - a lend, a claim, a begin, a borrow - says it gone, and checks that the slots and the stash are whole and lend on.

## A side that closes

A side that ends while its thread goes on (a Direct3D root that ends) closes, and `close()` never refuses - but a lender's close on a thread that may not block (a page's own) with a lend being read in place by a borrower still live (one read from the stash reads nothing of the range, and is not waited for): it would have to wait, so it throws `CannotWait` before it changes anything, and a close from a thread that may block does the whole job. One with nothing being read closes on any thread:

| A lend still out | The lender's close |
| --- | --- |
| not begun | withdrawn, no copy: nobody will read it; a borrower's `begin` finds it lost. Counted in `figures().withdrawn` |
| being read | waited out until the borrower marks it done, serving meanwhile ([`whileWaiting`](bell.md#serving-while-waiting)); taken back at once where the borrower's thread is said gone (a terminated worker) or there is none |
| done | nothing |

Then every pin is let go of, what is done given back, the side's repair taken off its identity's table - no repair touches the range after it went back to its memory's owner - and the side given up for the next lender. The caller may reuse what it lent once `close` returns. A borrower's close marks the lends it is reading done and gives its side up; lends not begun stay lent for the next borrower. Calls after a close throw.

## Measured

`scripts/bench-lending.mjs` runs the cycle bottlify's core measures its own lending by: one thread, 200 000 cycles after a warm-up pass of each mode, each lending 64 KiB at `(i & 31) * 64 KiB` over 4 MiB, one lend out at a time. Node.js 22 on a 4-core x86 VM, 3 runs each, the medians of 6 runs in both orders, against 1.3.0: in place (a lend, a borrow reading byte 0, a claim once done) 146 to 197 ns, against 433 to 761; with a stash (a lend, a claim before the read copying 64 KiB, the borrow) 1928 to 2439 ns, against 2493 to 3046. On Node.js 24, the address in two words (1.4), 6 runs of 3 interleaved with the tree just before it: in place 157 to 254 ns (one run under load; the rest 157 to 174), against 153 to 176. Slots given back out of order (1.4.2), on Node.js 22: 6 pairs of 5 runs interleaved with 1.4.1, in place 192 to 248 ns (median 207), against 195 to 237 (219); with a stash 2220 to 2308 ns (2276), against 2200 to 2419 (2316): level, within the spread. The lender said inside each lend (1.4.2, two fences a lend), on Node.js 24, 8 rounds of 5 runs interleaved with the tree just before it and with 1.4.1: in place 216 to 293 ns (median 224), against 185 to 373 (191) and 184 to 232 (196) - 33 ns a lend more; with a stash 6429 to 7502 ns (6852), against 6261 to 7730 (6621) and 6173 to 6934 (6574), within the spread (a 64 KiB copy costs Node.js 24 about three times what it costs Node.js 22 here). A claim indexed by where the lends start (1.4.2): 2 000 claims outside every lend out took 3.42, 35.04 and 292.82 ms with 128, 1 024 and 8 192 lends out, and take 0.24, 0.55 and 0.16 ms (medians of 5 runs, Node.js 24); the in-place cycle, 8 rounds interleaved, 246 to 435 ns (median 258) against 218 to 362 (228) - 30 ns a lend to keep the index - with a stash within the spread. Indexed at each lend's own size (1.4.2): a claim right past 8 192 lends of 1, 64 and 1 024 bytes one after another took 89.80, 22.41 and 1.46 us with one bucket of 64 KiB for every size, and takes 0.08, 0.25 and 0.07 (Node.js 24, medians of 5); the in-place cycle 192 to 204 ns (median 194) against 186 to 202 (190), 8 rounds interleaved, with a stash within the spread.
