# Bell and Doorbell - waiting on shared words

[Home](../README.md) · [Channel](channel.md) · [Ring](ring.md)

Bell is the synchronization primitive under Channel and Ring. A waiting thread looks at a shared word, registers its wait in a separate counter, looks again, and sleeps when needed. A publishing thread changes the word and only notifies when a wait is registered. The final check closes the window between looking and sleeping.

`waitFor`, `waitForAsync`, `wake`, `publish`, `ring` and `createSpin` (`@bottlify/cellar/advanced`) are the same waits and moves over an Int32Array of a protocol a host lays out itself. A closed word ends a wait with `closed` unless the watched word has moved first. `deadlineOf(timeoutMs)` makes an absolute deadline on the clock used by the wait. Without `Atomics.waitAsync`, async waits poll at approximately one millisecond. A blocking wait must not run on the browser main thread; `mayWait()` answers whether the calling thread may block (a worker may; a page's own thread, or one without `SharedArrayBuffer`, may not), by a wait that ends at once on the thread's own word, which makes nothing. Every blocking wait of Cellar goes through `waitFor`, and where it would sleep on a thread that may not block it throws `CannotWait` - before it serves or counts itself asleep - never the engine's `TypeError`: its message names what was waited for and says to use the async form or a worker. The answer is asked once a thread and kept (a load and a compare a sleep), asked again only where `Atomics.wait` is another function than the one it was asked of. A blocking wait on a word of memory that is not shared (a page that cannot share makes its memory its own) throws `CannotWait` too, saying so: no other thread can move the word, so it would never be met. A wait on the event loop there looks again on a later turn, as where there is no `Atomics.waitAsync`, so it answers what this thread moves meanwhile. A call that answers otherwise there keeps its own answer: a frame another thread reads back answers `later`, a place or reach refuses with its `RangeError`.

A wait counted nowhere (`sleeps` -1: a lock whose word says a thread sleeps on it) with no look first, no closed word and no hook to run sleeps straight after its caller's last move of the word, and asks why it cannot wait only where the engine refused the sleep - still `CannotWait`, still before it slept: a release that comes between a lock's `xchg 2` and the sleep notifies nobody, and the more the sleeper runs there, the more such releases ([Benchmarks](https://github.com/bottlify/cellar/blob/main/bench/notes-2.0.md#bell)).

A registered wait is not necessarily physically asleep. A worker terminated during a registered wait leaves its count behind; subsequent moves notify unnecessarily (the project measured about 50 ns per move on x86).

## Serving while waiting

A thread that blocks still serves what it is asked: `serveWhileWaiting(serve, { bell, sliceMs })` gives the thread a server that every blocking wait of Cellar runs - a link's or channel's `ask`, a ring's wait for room, a doorbell's wait, a place's or a reach's wait for the spaces of frames to give pages, a frame read back for a fault - and answers the function that takes it away. A thread has as many servers as it serves things: each space of frames it holds, a channel, a keeper; every one runs at every turn, in the order given. Where `bell` is a doorbell (`createDoorbell`, a link's `bell.memory`), a ring of it wakes the thread out of whatever it sleeps for, as a request on a channel it serves does; any other word is looked at once a `sliceMs`. A turn runs before a wait's first sleep and after each, the waited word looked at again after it; it is the thread's, not a wait's, so it serves every wait at any depth, and a wait made inside a turn runs none of them again. A thread others wait on gives its servers once - a keeper's thread serving its remote keeper's channel, say, so a worker it asks, which faults on a page only the keeper can read back, gets its answer while the keeper waits for that worker; a thread holding spaces of frames serves each, so its own place that waits for room is given pages by whichever space holds them:

```js
const stop = serveWhileWaiting(()=>space.settle());   // one for each space this thread holds
```

Without it, two threads each waiting on the other wait until one's time runs out, and a place waits its whole second for pages its own thread holds. With `bell` - the place of a word, `{ buffer, index }`, as a doorbell's memory is - a server runs only at a turn where that word moved since its last turn read it: at the first turn after it was given, then after each ring; a turn where nothing rang costs a load a bell and runs nothing. A ring this thread made before it waits (a place's demand, raised before its wait for room) is served before the wait's first sleep.

A sleep watches one word, the one the wait waits on, so a ring of another thread on a server's bell wakes nothing: the waits of a thread with servers sleep `sliceMs` at most between turns (1 ms by default, the least any server asks; at most a second), and a server's work from another thread is served that late at most. `sliceMs` Infinity is a server served only at the turns a wait makes anyway - before its first sleep, and once its word moved: one whose events this thread rings, or that ring the word the wait sleeps on. A thread none of whose servers asks a bound sleeps until its word moves, with no slices; a thread with no servers serves nothing.

Cellar's own servers of a thread are servers like any other: `serveKeeperChannel` serves its channel in every blocking wait of its thread, so a keeper's thread that waits on a worker answers that worker's keeper calls whatever carries them. What one server throws does not keep the others from running: it is thrown once they have, ending the wait (several in an `AggregateError`). The spin before a sleep runs no server: a wait whose word moves within the spin costs nothing more.

A wait may also serve something for itself alone: `waitFor`'s last argument, `serve`, runs in the same place as the thread's servers and before them - before each sleep, the word looked at again after it, a throw ending the wait. Its caller has every event it serves ring the word the wait sleeps on, so it takes no slice of its own: with no server of the thread asking a bound the wait sleeps until that word moves; with one, its slice bounds the sleep as in any wait. A ring's wait for room that reads another ring is one (`{ serve }`, [Ring](ring.md#write-directly-into-shared-memory)).

## Adaptive spin

Blocking waits can learn how many times to inspect the shared word before sleeping. A wait that still has to sleep decreases the next spin budget by one eighth down to a floor. A wait that sees a move keeps twice the work it needed; one in sixteen explores the full spin budget. This reduces wasted CPU when the other thread does long work, while preserving responsiveness for short handoffs. A wait whose deadline ends its spin early learns nothing of it, unless the spin got past what a sleep would shrink it to (seven eighths): a deadline of about the spin's own length, read a little before the spin began, is the whole spin.

`loopLateness()` says how late the event loop of a thread came to its waits where the platform loses wakes, a worker of WebKit's, and null elsewhere: `turnMs` its longest turn, `timerMs` the latest its guarding timer came, `asleepMs` the longest a wait slept on once that timer had seen its word moved and `lost` how many did, each with when it was (`turnAt`, `timerAt`, `asleepAt`) on that thread's `performance.now()`.

`createSpin`, `doorbell.spin`, `ring.roomSpin` and a Channel end's `spin` expose this mechanism. A wait that names its `spinMs` to a side that keeps a spin - a doorbell's `wait`, a link's or a channel end's `spinMs` - names the most that spin looks, and the spin still learns under it, a longer one named lifting no spin past what it learnt but by a wait that needed more: with more threads than cores, every hand-off a sleeping thread's wake, a wait that looked its whole named spin held a core the thread it waited for wanted, at every wait. A blocking `waitFor` that names no spin learns the thread's own, one for every such wait of the thread - a frame's, a lend's, a wait for room or for a record; only a number given to `waitFor` itself is a fixed budget. `node scripts/bench-bell.mjs` measures hand-offs against bare `Atomics.wait` and `Atomics.notify` ([Benchmarks](https://github.com/bottlify/cellar/blob/main/bench/notes-2.0.md#bell)). `SPIN_MS` is approximate: the budget is counted in looks, not elapsed time; an infinite blocking wait does not read the clock, and one with a deadline reads it once before its spin, which it cuts to the time left, and once a sleep: on a processor slower than the count assumes, a deadline is passed by a spin at most. Async waits that end without sleeping answer a promise made once; in node, the async waits asleep in a thread hold it with one timer between them. A spin may not exceed one second. Invalid times are refused.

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

A loop that waits thousands of times a second can go on with a function it keeps instead of a promise. `waitOver(seen, timeoutMs, quit)` answers how the wait ended where it did not sleep; otherwise it answers `null`, and `quit.over(end)` is called as it wakes (`quit.broke(error)`, should the wait itself fail). Only what the platform makes for a sleep is made. A ring's `waitBellThen(seen, timeoutMs, then, fail)` is the same over `waitBellAsync`, and a link's `idleThen(ready, then, fail, timeoutMs)` over `idleAsync`. `turnThen(then)` calls `then` after a turn, in the order of `turn()` below; in Chrome it is a message the thread sends itself, some 16 bytes where the promise's way makes about 150.

`turn()` is a promise settled after one turn of the thread's event loop: the timers due and the messages queued before it run first, for a thread that runs its work in slices between turns. In Node it is `setImmediate` twice: one pass of the loop runs an immediate after its I/O but its timers only at the start of the next, so a timer due before a turn begun inside a timer would run only before the second. Elsewhere it is an async wait on the doorbell that the thread rings itself at once, whose waking is a task of its own - not a nested zero timeout, which a browser clamps to 4 ms. In WebKit both turns are such a wait and then a timer, as a worker's wakes run there before all its timers and messages; only a `MessagePort`'s message, which passes through the page's thread, may still come after the turn. A wait sharing the doorbell is woken by that ring too, and looks again. [`src/hosts.cases.fixture.js`](../src/hosts.cases.fixture.js) checks the order in Node and in Chrome, on a page and in a worker, begun from a timer, a message and a promise.

Two waits on the event loop are in `@bottlify/cellar/advanced`. `timerAt(deadline, fire)` calls `fire` once a finite deadline of `deadlineOf` passes, however far: a host timer holds 2^31 - 1 ms at most, so a longer wait is armed in steps; its answer's `clear()` ends it. `waitForWake(look, wakes)` waits for a short one-shot wait (`look`, a promise) beside answers of the host that live longer (`wakes`): it answers what `look` settles to, or `'woke'` where one of `wakes` settled first, and throws the first rejection. Waits that share an answer of `wakes` share one subscription to it, so a loop that waits many times on one answer adds nothing each time; the caller cancels its `look` where it lost.

## WebKit loses wakes

A worker of WebKit's may miss a wake of `Atomics.waitAsync` that comes just as its event loop
turns, and then misses every one after it until something else turns the loop. Every wait of
Cellar's on the event loop (`waitAsync`, and all that sleep by it) is guarded: while one sleeps
in such a worker, one timer turns the loop every 8 to 16 ms, however many waits begin, and stops
about a second after the last. A blocking wait (`wait`) and a page's own thread lose none, and
other engines pay nothing. `WebAssembly.compile` and `instantiate` are
answered the same way and lost the same way: `turning(promise)` (`@bottlify/cellar/advanced`)
guards one. A worker's own `Atomics.waitAsync` has no such guard. `npm run
test:webkit` shows the wakes lost and the guard at work, in WebKitGTK, and that a thread's turns
leave it its timers there.
