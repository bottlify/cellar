# Lifecycle - a thread that ends, and what the host does

Cellar does not manage workers: the host starts and ends them. What it gives is a rule for each primitive: what a thread that ended leaves behind, and what the host does once it knows that thread has stopped. A timeout is never taken for a thread's end; only the host knows it (the worker terminated, its `exit` event, its last message), and it says so only after.

Ending normally is the same everywhere: stop taking new work, let what was accepted finish, close, then give back what the thread held. Ending abnormally (a worker terminated mid-call) differs by primitive:

## A host's shutdown

1. Stop giving the worker work.
2. Let what it accepted finish; or terminate it and wait for its `exit` event. A timeout is neither step, and is not proof the thread stopped. A browser's `Worker.terminate()` has no such event: the worker runs on a while after it (measured in Chrome 158, the browser gate's frames case: a reader terminated went on and entered its section once more). There the host waits for the worker's own sign that it stopped - a word it moves that stands still, a last message - before it says it gone.
3. Tell the keeper `writerGone(writer)` for its writer (`newWriter`, given to `answerKeeper`) and `release(prefix)` for each owner it was. If it handed a reservation's view to other threads, wait for those too.
4. Close its channel, link or ring; waits end with the closed error, and later calls fail at once.
5. Only then reuse its memory, its holder number, its names or its segment.

`src/editor.test.js` terminates an effect worker after a gated stripe, waits for its answer, and abandons the output without publishing it; `src/remote.itest.js` terminates the keeper's worker and closes the channel; `src/cache.test.js` drives `writerGone` and `release` by hand. The browser gate runs the ordering and host cases where the engine answers otherwise. A step the host skips is a loss it must count, not a reuse of memory someone may still touch.

| Primitive | Left behind by a thread that ended mid-work | What the host does |
| --- | --- | --- |
| [Cache](cache.md) | Reservations it did not commit, memory it held (`hold`), names of an owner it was | `keeper.writerGone(writer)` for its writer (`newWriter`, given to `answerKeeper`); `keeper.release(prefix)` for each owner it was. A reservation whose view was handed to other threads is given back only once those threads have stopped too: the host knows that, a timeout does not. A reader count it held inside `with` stays for the run: the count names no thread, and taking it back would take bodies from readers that are only slow; that body's room is lost, counted in `release`'s `waiting` |
| [Account](account.md) | What its holder holds; an operation cut between its words (a total moved, a kind not yet) | `release(holder)` gives back what the holder holds. An operation cut midway leaves the run's totals off by that one operation: the account is right again only when made anew, and the host that needs it exact makes it anew with the run |
| [Channel](channel.md), [Link](link.md) | Calls waiting for an answer that will not come | `close()` from any thread: waits end with `ChannelClosed` / `LinkClosed`, later calls fail at once. A new worker gets a new channel or link, never the old one |
| [Ring](ring.md) | A reservation not committed; records not yet read | `close()` from either side: the reader drains what was published and ends; a reservation never committed was never seen |
| [Journal](journal.md) | Nothing to clean: one writer, records written over | A new writer is a new journal; a reader of the old one reads what was written and then nothing |
| [Journal](journal.md) of many writers | A slot marked at work, its record not stamped | `journal.gone(writer)` for the writer's place in the table (`join`): the slot is said lost and taken again by the next lap. Said soon: the stamp's index has 30 bits |
| [Lending](lending.md) | Lends being read or not yet read; a sweep cut midway; stash committed and not counted | `gone('borrower')` or `gone('lender')` from any opening of the lending: no claim waits on a read that will not end, and the slots and the stash are given back as they are |
| [Table](table.md) | A counting cell cut mid-carry; a slot cut between its claim and held | The cell's reader says it half-written after a second (an error, not a value); a slot cut there stays claimed. The table is the writer's: a new writer makes a new one |
| [Bell](bell.md) | A wait's registration | Nothing: later moves ring once more than they need (about 50 ns each) |
| [Remote keeper](remote.md) | A request answered and not read; owners out | As for the cache: `writerGone` for the channel's writer, `release` for its owners, once the channel is closed |

What a primitive cannot take back safely it does not take back: a body pinned by a reader that ended, a slot cut in its claim. These are losses the host sees (a count, an error), never a reuse of memory someone may still touch.

## A keeper that does not open

`openKeeper` reads its saved index before it holds anything of the account: a disk that refuses an index file, or one it cannot read, fails the open with the account as it was and every file it opened closed (a pack still opening is let go of where it opens). What the fault model leaves out is a failure after the keeper's own memory is charged - the engine refusing memory partway through an open: the run is restarted, as after a thread that died in the middle of an account update. No fallback hides it.
