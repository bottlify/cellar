# Link - calls both ways between two threads

[Home](../README.md) · [Channel](channel.md) · [Ring](ring.md) · [Bell](bell.md)

A link joins two sides, each in its own thread or both in one. Each side calls the other by a target and a method with values, and answers the other's calls from its handlers. A side waiting for an answer still answers what it is asked meanwhile, at any depth: the other side often cannot answer without asking back. Underneath are two [rings](ring.md), one each way, and a [doorbell](bell.md#doorbell) per side that everything sent to that side rings.

```js
// thread A: a worker that may block
const memory = createLinkMemory();            // hand memory.b to thread B
const link = openLink(memory.a, { files: { size: name=>sizes.get(name) } });
const answer = link.ask('registry', 'get', ['HKCU\\Software']);

// thread B: one with an event loop to keep
const link = openLink(memory.b, { registry: { get: async key=>{
    // B asks A back before it answers; A answers while it waits.
    const size = await link.call('files', 'size', [key]);
    return { key, size };
} } });
await link.serve();                           // until either side closes the link
```

| API | Behaviour |
| --- | --- |
| `createLinkMemory({ capacity, words, slots, bellA, bellB })` | Two rings of `capacity` bytes (1 MiB), and `slots` calls in place a side (1, a power of two) of `words` words each way (4); a side's doorbell may be shared with whatever else its thread waits on. |
| `openLink(end, handlers, { words, spinMs, afterSend, onAfterSendFailure })` | Opens one side. `handlers[target][method]` answer the other side, a promise when it settles. |
| `ask(target, method, args, timeoutMs)` | Calls and blocks until answered, handling every call sent meanwhile. `timeoutMs` is the call's in all: the wait for room to send it counts, and a call whose time runs out before any of it went is taken back unsent ("not sent"), so the other side never runs it; one that went and was not answered in time is `LinkNotAnswered`, and the other side may still run it. A record begun is finished, its parts being one stream: the time may be passed by that. |
| `call(target, method, args, timeoutMs)` | Calls and returns a promise, settled by `pump` or `serve`. `timeoutMs` is the call's in all: its wait for room to send, its send, and its wait for the answer. One whose time runs out before any of it went is `LinkNotSent`; one that went and was not answered in time is `LinkNotAnswered`, its answer read by nobody, and the other side may still run it. A record not begun whose time passed while it waited is taken back at the next pump, as not sent; one begun is finished, its parts being one stream. |
| `askBytes(request, read, timeoutMs)`, `callBytes(request, read, timeoutMs)` | A call in place: blocks for its answer, or returns a promise of it; `read` reads the answer where it lies. `timeoutMs` is the call's in all: the wait for a free slot counts, and a call whose time runs out before it has one is `LinkNotSent`; one that went and was not answered in time is `LinkNotAnswered`, its answer read by nobody. |
| `pump()` | Handles everything sent so far: calls, word calls, answers. |
| `serve()` | Pumps on the event loop until the link closes. One `serve` owns a side: a second while it runs is refused. Asleep, it waits on one word, its side's bell: what the other side sends, room it frees in the ring this side writes, and a record a call left unsent here all ring it, so one wait serves every turn and none is left behind. |
| `bell` | This side's doorbell, for a thread that waits on the link with other work. |
| `close()`, `closed()` | Ends the link for both sides. |
| `figures()` | What this side sent, woke and slept, what it asked and how long it waited, the most it held at once - bytes not yet sent for a reader that did not read (`unsentBytesPeak`) and calls waiting for an answer (`waitingPeak`) - and the calls it refused for either bound (`refused`). |

## Values and failures

Arguments and answers are values of `codec.js`: undefined, null, booleans, numbers, strings, byte arrays, and arrays and plain objects of them. Anything else is refused when written. A record is decoded where it lies in the ring; byte arrays and strings decoded from it are copies of their own. A record longer than the ring's longest goes in parts, one after another, each carrying the whole's length, and is decoded once that many bytes are in. Large data is better not sent: name where it lies (a body in the [cache](cache.md), a range of a shared buffer) and send the name.

A handler that throws answers with its failure: the caller throws an `Error` with the same message and every own property that can cross (`code`, a list of what was missing). An answer that cannot cross is a failure too. A call to a target or method nobody answers fails with `link: nothing answers target.method`.

## Calls in place

Each side has `slots` calls in place: the request's bytes are written into the link's own shared memory, published by an atomic count, and answered the same way back, the answer read where it lies. No record or value is made, and a blocking one makes no promise either. This is the path for a protocol that takes turns millions of times, such as a slice asked for and each trap it raised answered, or a cache's keeper asked for room.

`askBytes(request, read)` copies the request into the next slot and blocks for the answer, handling everything the other side sends meanwhile; `callBytes(request, read)` hands back a promise that `pump` or `serve` settles. They go out in the order they were made and are answered in that order. A call made inside the wait for another takes the next slot, the slot of its own number however many calls were made while it waited for one; with every slot out and its answer a promise's, a thread that may block waits for one, and otherwise, or where a wait is to take it, the call is refused with an error that says so. An answer lies in its slot until `read` returns: a call made inside `read` that would take that slot is refused the same way, never written over the answer being read.

A word call is a call in place of the slot's whole size, its request and answer read as 32-bit words, one out at a time:

```js
link.request[0] = budget;
link.sendWords();                  // or: sendWords() then waitWords() to block
if (link.answered()) use(link.answer[0]);
```

`request` is this side's own words, not a slot: `sendWords` takes them as they are, then waits for the slot of its call to be free, so a call still out in that slot keeps its request, and words written meanwhile go with the next word call. A word call sent while another is out, or while one waits for its slot, is refused.

The other side answers every call in place with a `words(request, answer, length)` handler run by `pump`, so also inside any wait: the slot's words, and the request's byte count; it returns the answer's byte count (the whole slot where it returns nothing). Or it takes the call itself with `takeWords()` (the request, or null) and answers it later with `reply` and `answerWords(failure, length)`. The two sides' calls nest: one side's call can be out while it answers the other's. A handler that throws, or `answerWords(failure)`, fails the call; the asker's `askBytes`, its promise, `answered` or `waitWords` throws the failure. Calls in place and value calls are each in order, not in order with each other.

A value longer than a ring holds crosses in parts. A side that waits for room to write the next part reads what came in meanwhile, and serves a side of its own thread in place, so two sides sending long values to each other, or a link with both sides in one thread, both get through. A side that cannot block (a page's own thread) keeps what has no room for its next turn, and its `serve` takes the other side freeing room as a turn, as much as a word sent to it; the count of calls in place it answered is published only once everything it sent before them is in the ring, so a failure, a record sent before its answer, is there when the answer is seen. What it handles while it waits may call back: a call that hands back a promise goes out after the record; one that blocks for its answer could only go out after the record and is refused with an error that says so.

`afterSend` runs after every send has rung the other side, for a side whose peer must also be told another way, such as a word its running loop polls. The send is made by then, so what `afterSend` throws fails no call: it is counted (`diagnostics().afterSendFailures`) and handed to `onAfterSendFailure`, by default thrown where nothing catches it.

## Waiting, threads and closing

A blocking wait of a side serves its own side's calls, and the thread's hook (`whileWaiting`, [Bell](bell.md#serving-while-waiting)) serves whatever else the thread serves - a channel, a keeper - so a side that asks another, which needs this thread back through something else, is answered.


Blocking waits look at the doorbell before they sleep: for `spinMs`, for what a function `spinMs` returns as each wait begins, or by default as long as the side's waits learnt to ([adaptive spin](bell.md#adaptive-spin)). A side that serves on its event loop looks briefly after it handled something, then waits asynchronously. `timeoutMs` is a finite number of milliseconds: `0` is no wait, and so is a negative one (a deadline already past, as a time left counted down gives), `Infinity` (the default) none, and `NaN` or a non-number is a `RangeError`. On a thread that may block, `call` may block while it sends a record, and `callBytes` while it takes a slot; the promise is for the answer after the send.

When both sides are in one thread, a blocking `ask` or `waitWords` serves the other side in place, since the thread it would wait for is the one it blocks; it is the same mechanism a [channel](channel.md)'s blocking `ask` serves a `serveAsync` of its thread with. An answer that would need the event loop (a handler returning a promise) cannot come then, and the call throws rather than wait for ever.

A thread that may block waits for room when the ring is full; one that may not keeps what it could not write for its next pump. Once it holds `unsentLimit` bytes so (sixteen times its ring by default), or with `waitingLimit` calls (4096) already waiting for their answers, a new call is refused with `LinkNotSent`: not made at all, so the other side never runs it, as a call whose time ran out before any of it went. The one record that crosses the bound is admitted whole, so the most a side holds is `unsentLimit` plus that record; there is no smaller maximum message, since a record longer than the ring goes in parts and is bounded only by memory. A side that measured none of either on a game's run (Doom 3 on four executors) holds a reader that stopped reading to a plateau. Answers and the link's own records are never refused, so a side can always answer what it was asked. The deadline decides where a call would go, not the room: the first look for room in the ring, or for a free slot, is made whatever the time, so `0` sends where the room is there at once; after that a call whose time ran out while its side served what came in or settled earlier answers (their handlers and readers run meanwhile) is not sent, `LinkNotSent`. The bounds are this side's admission of calls, not a bound on all a link holds: answers are outside them, and a call whose caller's time ran out is still run by the other side. A bound that is not a whole number at least 0, or `Infinity`, is a `RangeError` at open. `close()` closes both rings: calls waiting fail with `LinkClosed`, calls after fail at once, and a side waiting for room is let go. What the other side wrote before the close is still handled by `serve`. A call in place owns its time and its outcome, not the slot: whatever `afterSend` does as it is sent - ends the side, has the answer read, calls again on the slot it freed - the call settles once, and its time never fails the call after it. A side ends once, the same way however it comes to: closed here, the other side's close seen by its `pump` (whoever calls it) or its `serve`, or a `serve` that failed, which closes the link for the other side too. It admits no call after, its calls still waiting fail with `LinkClosed`, and it lets go of all it held for calls (records not sent, a record coming in parts, the readers and promises of calls in place): an owner that keeps a closed side keeps none of it.
