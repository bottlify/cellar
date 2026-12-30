# Channel - calls between threads

[Home](../README.md) · [Bell](bell.md) · [Benchmarks](benchmarks.md)

Requests and responses occupy separate shared-memory slots. One client and one server own their respective sides for the life of the channel. Answers arrive in request order; a full channel waits for one slot to become available.

See the [page and worker quick start](../README.md#quick-start) for complete setup.

```js
// A worker that may block
const value = client.ask(request, { read: answer=>answer[0] });
// A thread with an event loop to keep
const valueLater = await client.call(request, { read: answer=>answer[0] });
```

| API | Behaviour |
| --- | --- |
| `createChannel({ slots, slotBytes, memory, at })` | Creates memory of `slots` slots (16, a power of two) of `slotBytes` each (4096), placed at `memory`, `at` (`channelBytes`) or in a buffer of its own; answers a `Uint8Array` of its range. |
| `openClient(memory, { spinMs, unsentLimit, identity })` | Opens the asking side. Each end is open once at a time: a second opening of one held throws; opened with its thread's `identity`, every call checks its fence first and marks itself inside, and an end whose thread was said gone is taken over - after a bounded wait for a call under way - the answers owed to that opening's requests read and dropped, never handed to a call of the new one; the old opening, a zombie, is refused with `Fenced` before it writes a request or reads an answer, and its close closes nothing. Opened with no identity, an end is the opening's for the channel's life: nobody can say it gone. `unsentLimit` is the bytes of requests held unsent, copied into the queue while every slot is out, each counted as it will take a slot (its length word and its bytes to a whole word, so a request of no bytes counts), past which a new call is refused: sixteen times the bytes of the channel's slots by default (a Link side's is sixteen times its ring), `Infinity` for no bound; a bound that is not a whole number at least 0 is a `RangeError` at open. |
| `openServer(memory, { spinMs, identity })` | Opens the serving side, once at a time as the asking one; one opened anew after another wrote an answer and died before it said so says it. Its `slotBytes` is the most an answer holds, the slot's, for a server that writes its answers where they fit. |
| `ask(request, options)` | Blocking request; optional timeout and in-place read callback. A request that has no room by its time is not sent (`ChannelNotSent`). It waits for a slot rather than queueing a copy. |
| `call(request, options)` | Asynchronous request; with no room, copied into the queue and sent once a slot frees, before any request made after it. `timeoutMs` is the call's in all: its wait for a slot, its send, and its wait for the answer. One whose time runs out before its request went is not sent (`ChannelNotSent`); one that went and was not answered in time fails as not answered (`ChannelNotAnswered`), its answer read by nobody. One that finds the queue already holding `unsentLimit` bytes is not sent (`ChannelNotSent`). |
| `serve(handler, options)` | Answers pending requests; blocks for work if needed. |
| `serveAsync(handler, options)` | Asynchronous serving. |
| `close()` | Ends the channel on both sides. |
| `server.clientFinished()` | After the last serve, wait for the client to leave its last call and finish closing. Only a true result lets the server reuse the channel storage. True closes the serving end too, so nothing of it touches that storage after. Before it did, the serving thread's waits wrote where they sleep at byte 0x50 of whatever lay there next, a compiled module in one program's run. Closing the server first cancels the current wait with false. Retry after the client closes. With identities on both ends from the same table, a completed repair of the lost client also satisfies this wait. |

A blocking `ask` to a server on the same thread that is waiting in `serveAsync` is served in place, and so is one that finds every slot out to such a server, which makes room for it: the event loop that would answer it is the one the ask blocks, so waiting would only time out. The ask finds the server by a number drawn into the channel's header when it was made, so a server opened through another copy of the memory (one posted apart) is found too. A server on the same thread that is not waiting is taken to be served from elsewhere, and the ask waits as usual.

A client holds at most `slots` requests in the channel's slots and about `unsentLimit` more in copies for them. A call that finds no slot is copied into the queue; the queue keeps call order, so a later call never overtakes it. Once the queue holds `unsentLimit` bytes, a new call is refused with `ChannelNotSent` before its copy is kept: the serving side never sees it. The one call that crosses the bound is kept whole, as a [Link](link.md) side keeps the record that crosses its own `unsentLimit`, so the most a client holds is the bound plus one request. A queued call whose time runs out gives its bytes back; a close drops every copy and fails the calls with `ChannelClosed`. The bound is the client's, not the channel's: it bounds what this client holds before it sends, not work the serving side has taken nor the time it takes; `Infinity` leaves it to the host's memory.

The request and answer are read where they lie, valid only inside their synchronous callbacks. The default answer reader returns a copy; use a read callback and reusable input buffers for allocation-sensitive blocking calls. Large payloads can remain in shared memory while the request identifies their location.

Inputs are byte views or arrays of integers 0-255; invalid inputs are refused. Invalid memory layouts are refused on open.

## Closing and errors

A handler that throws or returns too many bytes fails its request with `ChannelFailed`; subsequent requests can still be served. Asking from inside an answer reader and serving from inside a handler are prohibited.

A call refused by the bound was not sent, so the serving side never sees it; a host that still wants it calls again after a slot frees. The refusal is not a timeout: it happens at once, however long the call's own time was.

A timeout is the call's in all: the wait for a slot, the send and the wait for the answer count against one deadline. Its outcomes are distinct: a call that did not go is `ChannelNotSent` (the serving side never sees it); one that went and was not answered in time is `ChannelNotAnswered` (an `ask` too), and its answer, when it comes, is read by nobody; one ended by a close is `ChannelClosed`. A timeout is a finite number of milliseconds: `0` is no wait, and so is a negative one (a deadline already past, as a time left counted down gives), `Infinity` (the default) none, and `NaN` or a non-number is a `RangeError`. The deadline decides where a request would go, not the timer nor the room: a queued call whose time passed while the event loop was held is not sent, nor an `ask` whose time ran out while it made room (taking an earlier answer runs that call's reader, which may outlast it); both are `ChannelNotSent`. So `0` sends only into a slot free at once. A timeout does not cancel work already sent.

An `ask` from a thread that cannot block throws if it would have to sleep. If a request was already sent and the caller stops waiting, its answer is discarded.

Closing rejects subsequent calls and ends waits with `ChannelClosed`. Requests sent before close are still served and answers written before close remain available. Create a new channel when replacing a worker; do not reuse an old link as if the old endpoints were still alive.

A thread that serves a channel inside its blocking waits (`serveWhileWaiting`) is woken by a request whatever it sleeps for, a ring's room or another doorbell: it says in the channel's head which word of the memory it sleeps on, and a request notifies that word, moving nothing. Where that word lies in another memory, or past the buffer the asking side was opened over, the wait looks once a `sliceMs`, as at any other server.

Blocking waits use [adaptive spin](bell.md#adaptive-spin): `spinMs`, where an end is opened with one, is the most it looks.
