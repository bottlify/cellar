# Lifecycle - a thread that ends, and what the host does

Cellar does not manage workers: the host starts and ends them. What it gives is a rule for each primitive: what a thread that is finished leaves behind, and what the host does about it.

## One identity a thread, and its fence

A host cannot always know when a thread has stopped. In a browser, `Worker.terminate()` has no exit event: a worker told to end runs on a while (measured in Chrome 158, the browser gate's frames case: a reader terminated went on and entered its section once more), and a terminated worker cannot send a last message. A word that stands still is a guess: a thread not run for 100 ms looks the same. So Cellar does not ask the host to know. The host says a thread gone as soon as it decides the thread is finished, terminated or not, and Cellar makes that early word safe.

Each thread joins one table of identities ([`openIdentities`](api.md), in the shared memory) and opens every primitive with its identity: the pages' account (its opening id is the thread's id) and the frames on it (theirs is the account's), quiet's sections (its slot is the identity's place), a journal of many writers (its writer's word is the identity's place) and a lending (its lender's or borrower's side). `identities.gone(id)`:

1. **Fences** the id: its word in the table changes, and every call that changes shared memory - the pages' take, give, placing and growing, every call that takes the frames' lock and every fault, quiet's join, enter and ticket, a journal's commit, a lending's lend, claim, begin and done - loads its own identity's word before its first store and throws `Fenced` where it is fenced: one load. From its next call on the thread changes nothing.
2. **Waits** for what the thread holds only inside a call - the frames' lock or the pages' grow lock naming it, a journal writer's word at work, its quiet section, a lending's sweep or stash copy - a bounded time, `GONE_BOUND_MS` (1 s): those last microseconds, and a thread not run for a second is one the system starved. Letting go is let through while the thread's place is still its own (quiet's `leave`), so the wait ends as soon as it leaves.
3. **Repairs** each primitive from its words, as for a thread that died there: every repair opened on this thread with an identity of the table runs (`onGone`; the frames' before the account's, as the frames record pages the account would give back), each the same made twice, so the host may say a thread gone again - after it is sure it stopped - and what a zombie still did inside its last call is mended.
4. **Frees** the place. The next thread to join it is handed a new generation: a zombie holding the old id stays fenced. The repairs its own openings gave on this thread are dropped: they would refuse at their fence when another id is said gone after. A thread fenced or said gone opens nothing: every primitive's opening gives its repair (`onGone`), which refuses an id not live with `Fenced`, and a lending's side checks the fence before it is taken. `identities.freed(id)` says an id went through all four steps; a lending's side, held by one opening, is taken by another only from an id freed (a live or merely fenced one refuses it).

What is left, said plainly: a thread fenced while inside such a call and not run for longer than the bound wakes and finishes that one call's stores after the repair, into state the repair made anew; its next call is refused, and a second `gone` mends the account's words. Memory it was handed before its fence - a page it took, a range it reserved - is its own to write until it stops: no fence stops a plain store. A host gives such memory to another thread only once it knows the thread stopped, or after the bound.

[`src/identity.itest.js`](../src/identity.itest.js) says a worker gone while it takes and gives pages, enters sections, commits records and lends - and another while it maps, writes and unmaps frames - lets it run on 100 ms as a zombie, terminates it, says it gone again, and checks that nothing went through once fenced and every primitive is whole; the browser gate does the same to a reader of the frames on OPFS.

## A host's shutdown

1. Stop giving the worker work.
2. Let what it accepted finish, or decide it is finished: say it gone (`identities.gone(id)`), terminated or not. Say it again once it is sure the worker stopped.
3. Tell the keeper `writerGone(writer)` for its writer (`newWriter`, given to `answerKeeper`) and `release(prefix)` for each owner it was. If it handed a reservation's view to other threads, wait for those too.
4. Close its channel, link or ring; waits end with the closed error, and later calls fail at once.
5. Only then reuse memory it was handed, its holder number, its names or its segment.

`src/editor.test.js` terminates an effect worker after a gated stripe, waits for its answer, and abandons the output without publishing it; `src/remote.itest.js` terminates the keeper's worker and closes the channel; `src/cache.test.js` drives `writerGone` and `release` by hand. The browser gate runs the ordering and host cases where the engine answers otherwise. A step the host skips is a loss it must count, not a reuse of memory someone may still touch.

| Primitive | Left behind by a thread that ended mid-work | What the host does |
| --- | --- | --- |
| [Cache](cache.md) | Reservations it did not commit, memory it held (`hold`), names of an owner it was | `keeper.writerGone(writer)` for its writer (`newWriter`, given to `answerKeeper`); `keeper.release(prefix)` for each owner it was. A reservation whose view was handed to other threads is given back only once those threads have stopped too: the host knows that, a timeout does not. A reader count it held inside `with` stays for the run: the count names no thread, and taking it back would take bodies from readers that are only slow; that body's room is lost, counted in `release`'s `waiting` |
| [Account](account.md) | What its holder holds; an operation cut between its words (a total moved, a kind not yet) | `release(holder)` gives back what the holder holds. An operation cut midway leaves the run's totals off by that one operation: the account is right again only when made anew, and the host that needs it exact makes it anew with the run |
| [Channel](channel.md), [Link](link.md) | Calls waiting for an answer that will not come | `close()` from any thread: waits end with `ChannelClosed` / `LinkClosed`, later calls fail at once. A new worker gets a new channel or link, never the old one |
| [Ring](ring.md) | A reservation not committed; records not yet read | `close()` from either side: the reader drains what was published and ends; a reservation never committed was never seen |
| [Journal](journal.md) | Nothing to clean: one writer, records written over | A new writer is a new journal; a reader of the old one reads what was written and then nothing |
| [Journal](journal.md) of many writers | A slot marked at work, its record not stamped | `identities.gone(id)` (or the journal's `gone(id)`): the slot is said lost and taken again by the next lap. Said soon: the stamp's index has 30 bits |
| [Lending](lending.md) | Lends being read or not yet read; a sweep cut midway; stash committed and not counted | `identities.gone(id)` (or the lending's `gone(id)`) for the lender's or the borrower's identity: no claim waits on a read that will not end, and the slots and the stash are given back as they are |
| [Frames](frames.md), [pages](cache.md#pages-of-one-memory), quiet | The frames' lock, frames half moved; pages taken and not placed; the grow lock; a section entered | `identities.gone(id)`: the frames made whole from their words, the locks broken, the pages given back, the slot parted |
| [Table](table.md) | A counting cell cut mid-carry; a slot cut between its claim and held | The cell's reader says it half-written after a second (an error, not a value); a slot cut there stays claimed. The table is the writer's: a new writer makes a new one |
| [Bell](bell.md) | A wait's registration | Nothing: later moves ring once more than they need (about 50 ns each) |
| [Remote keeper](remote.md) | A request answered and not read; owners out | As for the cache: `writerGone` for the channel's writer, `release` for its owners, once the channel is closed |

What a primitive cannot take back safely it does not take back: a body pinned by a reader that ended, a slot cut in its claim. These are losses the host sees (a count, an error), never a reuse of memory someone may still touch.

## A keeper that does not open

`openKeeper` reads its saved index before it holds anything of the account: a disk that refuses an index file, or one it cannot read, fails the open with the account as it was and every file it opened closed (a pack still opening is let go of where it opens). What the fault model leaves out is a failure after the keeper's own memory is charged - the engine refusing memory partway through an open: the run is restarted, as after a thread that died in the middle of an account update. No fallback hides it.
