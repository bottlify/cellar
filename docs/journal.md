# Journal - one writer or many, many readers

[Home](../README.md) · [Ring](ring.md) · [Benchmarks](benchmarks.md)

A bounded journal for logs, traces and frame measurements, and for what many threads note at once (the stores a process makes into its code, every worker's trace). Writers do not wait for readers: old records are overwritten. Each reader follows its own sequence. Missing records are normal, unlike a Ring where unread records must be preserved.

## Example

```js
// engine.worker.js
import { createJournalMemory, openJournal } from '@bottlify/cellar';
const memory = createJournalMemory({ records: 4096, bytes: 1 << 20 });
postMessage({ journal: memory });
const journal = openJournal(memory);
function note(level, value){
    const record = journal.draft(16);
    record.setUint32(0, level, true);
    record.setFloat64(8, value, true);
    return journal.commit();
}
```

```js
// page.js - worker already created by the application
import { openJournal } from '@bottlify/cellar';
worker.onmessage = async({ data })=>{
    const journal = openJournal(data.journal);
    let next = journal.oldest();
    for (;;)
    {
        // Asleep until the writer commits record `next`: no timer, no poll.
        await journal.waitForAsync(next, 60_000);
        for (const end = journal.written(); next !== end; next = (next + 1) >>> 0)
        {
            const value = journal.read(next, record=>record.getFloat64(8, true));
            if (value !== undefined) console.log(value);
        }
    }
};
```

`openJournal` over memory that holds no journal - zeros, another primitive, a journal of another version's layout, or words of no shape a journal has (no records, a length that is no power of two) - throws `WrongLayout` before it changes anything ([Placing a primitive](api.md#placing-a-primitive)), so a caller tells "no journal here" from every other failure by its class.

## Waiting for records

`waitFor(sequence, timeoutMs)` waits until record `sequence` is committed - `read` finds it, or it is lost already - and answers true, or false where the time ran out first; `waitForAsync` is the same on the event loop. A reader that read every record before `sequence` waits so for the next. The journal's control words hold a doorbell and a count of the waits on it: a wait counts itself, then takes the doorbell's count, then looks, and sleeps from that count. A writer loads the count of waits as the load of its bracket (after it moves the count of bytes, or marks its slot, and before its first byte: a load it makes anyway, so a commit with no wait counted costs nothing more), and rings the doorbell once its record is committed where it found one counted. Both sides' steps are sequentially consistent: a writer that loaded the count before a wait counted itself had begun its record - the count of bytes past the end of the records committed, or its slot at work - and the wait's look sees that, and looks again within a millisecond rather than sleeping for a ring that does not come; a writer that loaded it after is ringing it. No record is missed. With many writers a record claimed is waited for until its writer stamps it, and one its writer dropped (a lap behind, or its slot at work) until the next lap's claim says it lost. A blocking wait serves the thread's servers (`serveWhileWaiting`) meanwhile, as every blocking wait does; on a thread that may not block, or over memory of one thread's (`shared: false`), it throws `CannotWait` naming `waitForAsync`, which there looks again turn by turn.

## Record lifetime

`draft(length)` gives the writer a private DataView to fill; `commit()` copies the chosen bytes into the journal and returns the sequence. `read(sequence, take)` copies into a reader's private scratch memory, validates the copy and calls `take(view, length)` only with a complete record. It returns undefined if the record is absent, not yet committed or overwritten before the copy completes.

Do not retain the scratch view beyond the callback. The next read reuses it; a nested read gets a view of its own. A longer record can require a larger scratch allocation, invalidating an older view. Normal writes and reads reuse scratch storage.

`oldest()` and `written()` bound candidate sequences; bytes may be overwritten before a reader reaches them. Counts use unsigned 32-bit wrapping arithmetic, including after 2^32 records and after 2^32 bytes: the journal marks where the count of bytes last wrapped, so a record whose bytes were written over is reported absent even when the writer has since written whole multiples of 4 GiB and the index still names it. The `first` memory option starts the sequence at a specified value. `shared: false` uses an ArrayBuffer for readers on the writer's own thread.

## Many writers

`createJournalMemory({ writers, records, slotBytes })`, `writers` a number (up to that many at once), makes a journal many threads write: a record a slot, `records` slots (rounded up to a power of two) of `slotBytes` each (rounded up to 8; the longest record, `maxRecord`). It is opened with `openJournal` like the one writer's, and the names are the same. A writer is opened with its thread's identity (`openJournal(memory, { identity })`, [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)): it joins the journal's own table of writers, `writers` places long - a place free, or one whose identity was said gone to the end - and gives it back at its `close()`; a reader needs none. The table is the journal's, not a word per place of the identities' table: 32 writers take 32 places (4 KiB), however many threads the run has. Every place a live writer's, the opening is refused (`RangeError`). A writer said gone (`identities.gone(id)`, or the journal's `gone(id)`) is fenced: its next `commit` throws `Fenced`. A writer drafts in its own memory (`draft(length)`, `length <= slotBytes`) and `commit()` claims the next sequence by an atomic add, marks its slot at work, copies the record in and stamps it done; a reader asks `read(sequence, take)`, `lost(sequence)`, `written()`, `oldest()` and `first()` (`lost` is the one writer's too: before `oldest`).

```js
const memory = createJournalMemory({ writers: 16, records: 1024, slotBytes: 16 });
// on any thread
const journal = openJournal(memory, { identity });  // this thread's: identities.join()
const note = journal.draft(12);
note.setUint32(0, address, true);
note.setUint32(4, size, true);
note.setUint32(8, writer, true);
journal.commit();                 // its sequence, or -1: dropped (below)

// a reader, at its next slice
while (next !== journal.written())
{
    if (journal.read(next, take) !== undefined)
    {
        next = (next + 1) >>> 0;  // read
    }
    else if (journal.lost(next))
    {
        dropAll();                // lost: what it held is stale
        next = (next + 1) >>> 0;
    }
    else
    {
        break;                    // claimed, not done yet: here again next time, never passed
    }
}
```

What differs from one writer:

| Case | What happens |
| --- | --- |
| `written()` | The next sequence to be claimed. A record before it may be claimed and not done yet: `read` answers undefined and `oldest()` stays at or before it, so a reader stops there and comes back - it never passes it. |
| Lost | A record more than a lap behind the claims (`oldest()` past it): written over, or never done before the record a lap on, in its slot, was claimed. `read` never answers one, so every sequence a reader passes is read or said lost. |
| Two writers on one slot | Index `i` and `i + slots` in flight at once, when writers outrun the ring: one compareExchange takes the slot from a record done before both; the other writer drops its own record, `commit()` answers -1, and readers find it lost once its slot is claimed again. A writer that finds the slot at work drops its record whoever is at work: a writer's bytes cannot be stopped, so a slot taken under them would be handed on torn. |
| A writer that ends between claim and stamp | Its owner says it gone (`identities.gone(id)`): fenced, waited for while at work a bounded time, then where it left its slot at work, the slot is said lost at once (`lost`) and the next lap's writer takes it as from a record done. Its word in the table says the stamp it marks under, stored before the mark, so `gone` finds the slot or knows there is nothing to undo. Not said gone, readers still wait only until a lap later, but its slot stays at work and every record that lands there is dropped. |
| Cost | Four atomics a record for a writer: the add, the compareExchange, the load (of the count of waits) and the stamp, and two plain stores of its word in the table, set before the mark and cleared after the stamp (each writer's word stands in a 128-byte line of its own); four for a reader: the load of the claims, the load of the stamp, a store of its own and the stamp loaded again. |

The proofs, step by step, are in the header of [`src/journal.js`](../src/journal.js). [`src/journal-slots.itest.js`](../src/journal-slots.itest.js) runs 2, 4 and 8 writers and two readers on threads of their own over 1 to 4 096 slots: every record a reader accepts carries a checksum and is the one its writer was answered at that sequence, and accepted plus lost is every sequence passed; and a writer terminated mid-run, said gone, leaves nothing dropped after.

Measured on 4 cores (`scripts/bench-journal-writers.mjs`, 5 runs of 1 000 000 records of 16 bytes a writer, 4 096 slots, medians): one writer's journal 25.4 M records a second; many writers 16.5 to 18.1 M with one writer, 9.0 to 9.6 M with 2, 7.9 to 9.9 M with 4 and 7.6 to 8.4 M with 8 (8 on 4 cores; two rounds of 5 runs, the table of writers in); a bare slot ring (an add, the bytes, a stamp - no mark, no check, a reader that can be handed a torn slot) 42.8 M with one, 10.1 M, 10.3 M and 10.8 M. Contended, the count of claims every writer adds to is the cost. A reader's record: 42 ns many writers, 41 ns one writer, 7 ns bare (no copy, no check).

## Memory ordering

**Portability contract:** as of 0.12.2, shared Journal copies use plain memory operations bracketed by a sequentially consistent atomic store/load pair on each side. The writer publishes its byte head and loads it back before copying; the reader stores to its thread's own word after copying (one word a thread, shared by every journal it reads, made at its first use) and loads the head to validate the copy.

The guarantee depends on the barriers emitted by JavaScript engines for these atomic pairs on x86 and ARM64. It is not a formal guarantee derived solely from the ECMAScript memory model for racing plain accesses. This limitation matters when targeting a new engine or architecture. Do not treat Journal as lossless storage or claim universal formal memory-model safety. Checked: V8 (Node 24, Chrome 158) on x86-64 and ARM64, by the gate below; JavaScriptCore and SpiderMonkey are not measured, and a page that runs on them takes the Journal's ordering as not shown there.

Measured on ARM64, 2026-11-26: Apple M4 Pro (8 performance and 4 efficiency cores), macOS 27.2.1, on AC power, with Node 24.10.0 (V8 13.6) and Chrome 158.0.8127.38. The test was a seqlock litmus of the bracket alone: one writer and two readers over a block of 16 words, 8 s an arm. A copy counts as torn when the reader kept it after reading the same even sequence on both sides, yet the copy mixes two writes. There were two Chrome runs. The second ran with Chrome's background throttling off; its page was never hidden and no timer ran more than 2 ms late.

| Arm | Node torn / kept | Chrome, run 1 | Chrome, run 2 |
| --- | --- | --- | --- |
| No atomics at all (control) | 69,678,850 / 352,641,024 | 132,765,770 / 478,683,136 | 127,367,301 / 485,617,664 |
| Atomic sequence, no bracket | 227 / 895,560 | 4 / 1,027,622 | 26,144 / 34,520,854 |
| Bracket on the writer only | 0 / 725,107 | 0 / 4,924,137 | 5,283 / 491,118 |
| Bracket on the reader only | 0 / 167,675 | 0 / 3,557,425 | 0 / 5,483,084 |
| Bracket on both sides (the contract) | 0 / 131,673 | 0 / 1,041,778 | 0 / 100,993 |
| Every word atomic | 0 / 14,026 | 0 / 132,190 | 0 / 10,977 |

Without the bracket, plain copies tear on this processor. With it on both sides, none did. The bracket on the writer alone does not hold. The torn copies hold words newer than the sequence the reader checked: the reader's plain loads were satisfied after its second load of the sequence. The reader's side is what closes that, and it gave 0 in 5,483,084 copies, where the unbracketed rate predicts about 4,150. The writer's side guards the store order the reader relies on. It is kept although these runs did not need it. On x86 every arm gave 0, so x86 cannot tell the arms apart.

The journal itself, under the gate below, on CI's runners with Node 22, 2026-11-26 (first run, 3 s a mutant, one writer and two readers). A second run tore the journal with no bracket 3 times on macOS and 156,593 on Linux, so the mutants now race 10 s:

| Journal | macOS ARM64 (`macos-latest`) torn / read | Linux ARM64 (`ubuntu-24.04-arm`) torn / read |
| --- | --- | --- |
| as it is | 0 | 0 |
| no bracket | 3,303 / 17,378,006 | 184,957 / 1,723,701 |
| no reader's side | 0 / 16,653,583 | 0 / 8,084,708 |
| no writer's side | 0 / 12,753,600 | 233 / 114,205 |

The journal tears without its bracket on both machines. Which side alone a machine needs differs: the Linux runner needed the writer's, the Chrome copy on the M4 Pro the reader's. So the contract is both sides.

Both journals on CI's runners with Node 22, 2026-12-05 (commit 893e5c4: 10 s a mutant; many writers' case then two writers lapping eight slots of 64 bytes, two readers on the oldest and the newest), and many writers' journal in Chrome 158.0.8127.108 on a Windows ARM64 machine, as an outside audit saw it on 88d0c27:

| Mutant | macOS ARM64 torn / read | Linux ARM64 torn / read | Windows ARM64, Chrome |
| --- | --- | --- | --- |
| one writer, no bracket | 245,247 / not recorded | 220,922 / not recorded | not recorded |
| one writer, no reader's side | 0 / not recorded | 0 / not recorded | not recorded |
| one writer, no writer's side | 0 / not recorded | 1,190 / not recorded | not recorded |
| many writers, no bracket | 1,060 / 154,386,525 | 0 / 118,469,019 | 0 / 161,946,284 |
| many writers, no reader's side | 66 / 114,549,481 | 7 / 120,425,892 | not recorded |
| many writers, no writer's side | 0 / not recorded | 0 / 95,008,475 | not recorded |

One writer: the Linux runner tears without the writer's side, the Mac tears with neither side alone taken out, and both tear without the bracket. Many writers: only the Mac tore without the bracket; on Linux and on the Windows machine that shape tore seldom or never, though plain copies of another shape tore there (on the Windows machine 3,864 bare copies in 26,108,134). A machine that never tears a case's shape cannot judge its mutants, so each case now has a matched control (below), and many writers' case was made to tear more (records of 256 bytes, readers on the slots lapped next, 30 s a mutant): not measured on ARM64 yet.

The contract is held by a gate, not by these tables. [`src/ordering.itest.js`](../src/ordering.itest.js) races the journal's writer against two readers, and many writers' journal - two writers lapping eight slots of 256 bytes, two readers reading again and again the slots the writers lap next, and the newest - the same way, and fails on any torn record it is handed. It then runs a control with no atomics and a copy with no bracket. A machine that tears neither cannot show that the bracket is what holds the journal, and there the second test says "not measured". [`scripts/ordering-mutants.mjs`](../scripts/ordering-mutants.mjs) (`npm run test:ordering`) takes the bracket out of the journal: both sides, and each side alone, for one writer and for many. It first proves every mutant applies (each line it cuts stands in `journal.js` exactly once, and the cut source differs), on every machine. Each case has a matched control: its shape - the same writers, copy length and reads - with no bracket at all. Where the control tears, the case's mutants are judged; where it does not, they are "not measured" there, never survived or killed. A mutant counts as killed only when its own case counts torn records; a case failing any other way under a mutant (no record read, a throw, a timeout) fails the job as an error of the mutant or the case. Each journal without its bracket must be killed wherever its control tears; each side alone is reported, since machines answer it differently. Each verdict prints the mutant's torn rate beside its control's. CI runs both on ARM64 (Linux and macOS) with `CELLAR_EXPECT_REORDERING=1`, where a machine that measures no case fails the job. The same bodies (`src/ordering.cases.fixture.js`), controls and mutants run in Chrome under [`scripts/browser-gate.mjs`](../scripts/browser-gate.mjs) (`npm run test:browser`), on CI's arm Mac: a copy in Chrome tore on the side Node.js did not.

See the source comments in [`src/journal.js`](../src/journal.js) and the [benchmark notes](https://github.com/bottlify/cellar/blob/main/bench/notes-2.0.md#journal).
