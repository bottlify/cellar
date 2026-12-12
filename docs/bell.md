# Bell and Doorbell - waiting on shared words

[Home](../README.md) · [Channel](channel.md) · [Ring](ring.md)

Bell is the synchronization primitive under Channel and Ring. A waiting thread looks at a shared word, registers its wait in a separate counter, looks again, and sleeps when needed. A publishing thread changes the word and only notifies when a wait is registered. The final check closes the window between looking and sleeping.

`waitFor`, `waitForAsync`, `wake`, `publish` and `ring` can also be used over an Int32Array for a custom protocol. A closed word ends a wait with `closed` unless the watched word has moved first. `deadlineOf(timeoutMs)` makes an absolute deadline on the clock used by the wait. Without `Atomics.waitAsync`, async waits poll at approximately one millisecond. A blocking wait must not run on the browser main thread; `mayWait()` answers whether the calling thread may block (a worker may; a page's own thread, or one without `SharedArrayBuffer`, may not), by a wait that ends at once on the thread's own word, which makes nothing. Every blocking wait of Cellar goes through `waitFor`, and where it would sleep on a thread that may not block it throws `CannotWait` - before it serves or counts itself asleep - never the engine's `TypeError`: its message names what was waited for and says to use the async form or a worker. The answer is asked once a thread and kept (a load and a compare a sleep), asked again only where `Atomics.wait` is another function than the one it was asked of. A blocking wait on a word of memory that is not shared (a page that cannot share makes its memory its own) throws `CannotWait` too, saying so: no other thread can move the word, so it would never be met. A wait on the event loop there looks again on a later turn, as where there is no `Atomics.waitAsync`, so it answers what this thread moves meanwhile. A call that answers otherwise there keeps its own answer: a frame another thread reads back answers `later`, a place or reach refuses with its `RangeError`.

A registered wait is not necessarily physically asleep. A worker terminated during a registered wait leaves its count behind; subsequent moves notify unnecessarily (the project measured about 50 ns per move on x86).

## Serving while waiting

A thread that blocks still serves what it is asked: `whileWaiting(hook, sliceMs)` gives the thread a function every blocking wait of Cellar runs before it sleeps and between sleeps of `sliceMs` (1 ms by default) - a link's or channel's `ask`, a ring's wait for room, a doorbell's wait, a frame read back for a fault. It is the thread's, not a wait's: one hook serves every wait at any depth, and a wait made inside the hook does not run it again. A thread others wait on gives it once - a keeper's thread serving its remote keeper's channel, say, so a worker it asks, which faults on a page only the keeper can read back, gets its answer while the keeper waits for that worker:

```js
whileWaiting(()=>{ server.serve(answer, { timeoutMs: 0 }); });
```

Without it, two threads each waiting on the other wait until one's time runs out. Cellar's own servers of a thread join the same hook without taking the host's place: `serveKeeperChannel` serves its channel in every blocking wait of its thread, before the host's hook, so a keeper's thread that waits on a worker answers that worker's keeper calls whatever carries them. What one of them throws does not keep the others or the host's hook from running: it is thrown once they have, ending the wait as the hook's throw does (several in an `AggregateError`). What the hook throws ends the wait it ran in. `whileWaiting(null)` takes it away. The spin before a sleep does not run it: a wait whose word moves within the spin costs nothing more.

## Adaptive spin

Blocking waits can learn how many times to inspect the shared word before sleeping. A wait that still has to sleep decreases the next spin budget by one eighth down to a floor. A wait that sees a move keeps twice the work it needed; one in sixteen explores the full spin budget. This reduces wasted CPU when the other thread does long work, while preserving responsiveness for short handoffs. A wait whose deadline ends its spin early learns nothing of it, unless the spin got past what a sleep would shrink it to (seven eighths): a deadline of about the spin's own length, read a little before the spin began, is the whole spin.

`createSpin`, `doorbell.spin`, `ring.roomSpin` and a Channel end's `spin` expose this mechanism. An explicit `spinMs` selects a fixed budget instead. `SPIN_MS` is approximate: the budget is counted in looks, not elapsed time; an infinite blocking wait does not read the clock, and one with a deadline reads it once before its spin, which it cuts to the time left, and once a sleep: on a processor slower than the count assumes, a deadline is passed by a spin at most. Async waits that end without sleeping answer a promise made once; in node, the async waits asleep in a thread hold it with one timer between them. A spin may not exceed one second. Invalid times are refused.

## Doorbell

Several rings may share one Doorbell, so a thread can wait for all of them at once.

```js
// reader loop; both rings already share this doorbell
for (;;)
{
    const seen = doorbell.seen();
    ringA.drain(takeA);
    ringB.drain(takeB);
    doorbell.wait(seen);
}
```

The loop above illustrates waiting order only; a real loop also handles close, bounded drains and shutdown. Read `seen()` before checking every source. If a writer publishes after that point, the generation changes and the wait cannot miss the new work. A bounded drain with work left must not wait for a fresh notification. A page uses `waitAsync` instead of `wait`. `waitAsync(seen, timeoutMs, quit)` with a `quit` object (`{ asleep: false, ended: false }`, `ended` false again before each wait) is a wait its owner can end at once: `bell.quit(quit)` rings it awake, takes it off the count of sleepers and lets its thread go there and then, and the wait answers `closed` without touching the doorbell's words again - so the owner may give the memory back right after (a link's close ends so every wait it made on the event loop: its serve's and each `idleAsync`'s).

A doorbell's memory is a plain value, `{ buffer, index }` (the shared buffer and the count's word in it; `createDoorbell` answers it, placed in a `WebAssembly.Memory` or a `SharedArrayBuffer`), posted as it is. A thread handed only that - a translator's worker that rings its engine's doorbell once an answer is posted - opens it with `openDoorbell(memory)` and calls `ring()`, which moves the count and notifies only where the word after it says a wait sleeps, answering whether it notified; the layout stays Cellar's, so such a thread writes no word of it by hand. [`src/bell.test.js`](../src/bell.test.js) has a worker given only that value ring a doorbell placed in a `WebAssembly.Memory`: a hundred rings with nobody asleep notify nobody, and the ring after the owner sleeps wakes it.

`turn()` is a promise settled after one turn of the thread's event loop: the timers due and the messages queued before it run first, for a thread that runs its work in slices between turns. In Node it is `setImmediate` twice: one pass of the loop runs an immediate after its I/O but its timers only at the start of the next, so a timer due before a turn begun inside a timer would run only before the second. Elsewhere it is an async wait on the doorbell that the thread rings itself at once, whose waking is a task of its own - not a nested zero timeout, which a browser clamps to 4 ms, nor a message, which would run before the tasks already waiting. A wait sharing the doorbell is woken by that ring too, and looks again. [`src/hosts.cases.fixture.js`](../src/hosts.cases.fixture.js) checks the order in Node and in Chrome, on a page and in a worker, begun from a timer, a message and a promise.
