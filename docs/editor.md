# A video editor on the declared API

[Home](../README.md) · [Cache](cache.md) · [Remote keeper](remote.md) · [Ring](ring.md) · [Bell](bell.md) · [Table](table.md) · [Journal](journal.md) · [Account](account.md)

This page walks a multi-threaded video editor's scenario on the declared API only, as audit item CL14 asks, and states what the API lacks for it. The editor itself is not built, and belongs to another project: [`src/editor.test.js`](../src/editor.test.js) is the same scenario as a Cellar test, with decoder threads simulated by two readers in one thread (the remote path is [`remote.itest.js`](../src/remote.itest.js)) and the effect threads real workers. The codecs and the GPU are the host's; Cellar supplies the shared memory, the keeper, the threads and the ordering. The browser gate checks the one platform call the decoder path depends on, `VideoFrame.copyTo` into a shared view, and reports the host's codecs and GPU where they are absent.

## The scenario

| Step | Declared API | What it costs |
| --- | --- | --- |
| A decoder writes a frame | `reader.reserve(name, bytes, reserveFlags({ fixed: true }))`, the writable view of a segment; `VideoFrame.copyTo(view)` (`AllowSharedBufferSource`); `reader.commit(name)` | no copy: the decoder writes straight into shared memory. A fixed frame lies in a shared segment, a fixed buffer, however large up to a whole segment, so a host that writes frames with `copyTo` (or hands them to `GPUQueue.writeTexture`) reserves them fixed and sets `segmentBytes` to its largest frame at least: 16 MiB for 1080p RGBA (8 MiB), 32 MiB for 4K (33,177,600 bytes). A frame not fixed and past a quarter of a segment takes a segment of its own, a growable buffer, whose view Chrome 158's `copyTo` refuses ("must not be resizable"); a fixed frame larger than a segment is refused at its reserve. The budget counts a frame's pages, not its segment's. Over another thread the same calls go through a [remote keeper](remote.md) on a channel or a link. |
| A window stays hot, the rest on OPFS | `reserveFlags({ idle: 'stay' })` on the window, the default on the rest; the keeper's `coldAfterMs`, `sweep`, and `with(name, read, { wait: true })` | the window is read where it lies; a frame out of it goes cold, is written to OPFS, and a read raises it (a copy from the disk into a segment). There is no read in place of a body on the disk: the disk is not addressable. |
| Effects: stripes by N threads | one `reader.reserve(name, bytes)` for the output; the view posted to the workers (a `Uint8Array` over a `SharedArrayBuffer`, its memory shared, not copied); each worker writes its stripe and says it is done; the reserving thread waits for every one and checks the epoch before it commits | no copy: every stripe is written in the frame's own shared memory. A [Ring](ring.md) carries the descriptors and a [Bell](bell.md) wakes the workers. On a seek the owner stops intake, waits for the active stripes and abandons the output; it never commits a stale frame. |
| Seeking cancels stale work | a `Table` row with the current epoch, read by each worker before a stripe; the seek stores the next epoch | the workers stop at the next stripe; work queued under the old epoch writes nothing. The Ring's descriptors carry the epoch they were made under. |
| One budget for frames, effects and queues | the [Account](account.md)'s `frames` kind for the keeper's segments (frames and effect outputs), `queues` for the Ring, Table and Journal memory, charged once with `memoryBytes(memory)` | one limit, one report: `account.figures()`. |
| Progress and a profile | `Table.add` on a counting column; `Journal.draft`/`commit` a record a thread | no copy of the frame in either. |
| Preview and export | a reader's `with(name, read)` for a hot frame, or the same view the effects wrote; `VideoFrame`/`GPUBuffer` take the view | the Cellar path copies nothing; a GPU upload or a `VideoFrame` the platform makes from the view is the platform's copy, not the library's. |

## What is missing

Three things the scenario needs are not primitives; the test shows the patterns and the docs state them. One is a missing sentence, added with this page.

- **A body many threads write.** A reservation is its writer's: one thread reserves, and other threads it hands the view to write their stripes; only the reserver commits. The commit is a compare-and-swap on the reservation's mark, not a barrier for the stripe writers: the reserver waits for every stripe's completion and checks the epoch before it commits, and it does not abandon, release or reuse the buffer until all have stopped. This was not stated; [Cache](cache.md#writing-and-ownership) now says it. Nothing new is needed for the pattern, and the test uses it, including a seek in the middle of a stripe.
- **Cancellation.** There is no `Ring.cancel` or epoch in the Ring: a seek is a `Table` word every worker reads, and stale descriptors write nothing. That is the general solution: a word any thread reads, not a second protocol. The test covers it.
- **A read in place on the disk.** A body on OPFS is not in memory, so reading it is a raise (a copy into a segment). The window is what is read in place; a frame out of it is read after a raise. No API can avoid that copy.

Two API shapes are *not* missing but are worth naming: a queue's memory is charged by the host with `memoryBytes` (there is no `openRing({ account })`), and a decoder's `VideoFrame.copyTo` into a shared view is the browser's `AllowSharedBufferSource`; the Node test stands in a `fill` for it, and the browser gate checks the call itself, without a codec, and reports where the host has no frame, codec or GPU.

## The test's acceptance

`node --test src/editor.test.js`:

- two decoder readers put 168 frames into the keeper, 8 of them read back where they lie;
- three window frames stay hot while an older one goes cold and comes back whole;
- in 160 streamed frames the hot bytes peak under the 8 MiB share of the account, the frames and queues kinds stay under their ceilings and the account under its limit;
- four effect threads write the stripes of one 320 x 180 frame in place, every byte of every stripe is checked, the preview reads the same shared bytes, and a job queued under the epoch before a seek writes nothing;
- a seek in the middle of a stripe: the first round is in the buffer, the epoch moves, the thread stops, and the owner abandons the output without publishing it;
- the effect threads' comparison is the separate `node scripts/bench-editor.mjs 7`: a 4 MiB frame, 10 repeats (40 MiB a job), one thread against four, warm, seven alternated rounds; median 14.85 ms against 5.02 ms (ranges 14.34-17.58 and 4.37-6.81) on Windows 11 on Apple Silicon, Node 26.13.1. It compares the threads' fill, not Cellar; the test asserts the bytes;
- a Table counts progress, a Journal records the profile, and a Ring hands its descriptor back whole;
- in a browser, the host case copies a `VideoFrame` made from a canvas (no decoder: it proves the copy into Cellar's memory, not a codec pipeline) with `copyTo` into a keeper's reservation - 64x64, 1080p and 4K frames reserved fixed, `segmentBytes` the frame's rounded to a power of two (16 MiB at least), so each lies in a shared segment - commits it and reads it back whole against the host's own copy, no codec built or called; a refused copy or a frame not in a shared segment fails. It says what the host answers for a segment of its own, and reports the host's `VideoDecoder`, `VideoEncoder` and WebGPU; a platform without a frame skips and says so.

