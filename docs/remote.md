# Remote keeper - the cache from another thread

[Home](../README.md) · [Cache](cache.md) · [Channel](channel.md) · [Link](link.md)

A Reader on a thread that is not the Keeper's asks the Keeper for room and for cold bodies (`KeeperCalls`); an owner of names asks for names of its own and lets them go. The remote keeper is that conversation, once: a fixed binary request and answer, served on the Keeper's thread, carried by a channel or by a link.

```js
// the Keeper's thread
const answer = answerKeeper({ keeper, owners: { own: kind=>`${kind}/${++n}/`, release: (prefix, held)=>keeper.release(prefix) } });
serveKeeperChannel(channel, answer);                 // or: openLink(end, mine, { words: keeperWords(answer) })

// the Reader's thread
const client = openKeeperClient(openClient(channel)); // or: openKeeperClient(linkCarrier(link))
const reader = createReader({ shared, keeper: client.keeper }); // shared: keeper.shared, handed once
const place = await client.reserveLater('texels/1/a', 4096, reserveFlags({ onlyCopy: true, disk: 'run' }));
```

| API | Behaviour |
| --- | --- |
| `answerKeeper({ keeper, owners })` | The Keeper's side: answers a request where it lies into the memory it is handed. `owners` (`own`, `release`) is optional; without it an owner's request is a failure. |
| `serveKeeperChannel(memory, answer)` | Serves a channel on the event loop until either side closes it; `ended` once it is, every request sent before the close answered. Where the thread may block, it looks for the next request briefly before it waits on the event loop. |
| `keeperWords(answer)` | The handler of a link's calls in place (`openLink`'s `words`) on the Keeper's side. |
| `linkCarrier(link)` | A link's asking side as the client's carrier: its calls in place (`askBytes`, `callBytes`). |
| `openKeeperClient(carrier, { onFailure })` | `keeper` (`KeeperCalls` for `createReader`, `ownThread` false: the Keeper is the other side's; its `claim` and `reserve` carry the reader's identity, so a claim is made and lifted from a worker as on the Keeper's thread, the repair of its gone running on any thread's reader), `reserveLater`, `own`, `release`, `releaseLater`, `room` (the Keeper's `makeRoom`, an [account](account.md)'s `room` on this thread). |

## Which carrier

- **Channel** for a thread the Keeper's thread never waits on (a worker writing the cache on its own). Requests are out at once up to the channel's slots, more wait for room, and they are served on the Keeper's event loop.
- **Link** (its [calls in place](link.md#calls-in-place), sized for the longest name with `words`, and `slots` for the calls out at once) for a thread the Keeper's thread calls and waits on. A link's waiting side answers the other's calls inside its wait, so the Keeper's thread answers a reserve while it waits on that thread, and that thread answers the Keeper's calls while it waits for its reserve. A channel's server answers inside every blocking wait of the Keeper's thread as well (`serveWhileWaiting`, [Bell](bell.md#serving-while-waiting)), so a worker the Keeper's thread waits on is answered over either carrier.

Both carry the same bytes, and blocking and asynchronous calls use the same format.

## Format

Little-endian 32-bit words. A request is five words, then the name as its UTF-16 units, two bytes each, little-endian, exactly as many bytes as its fifth word says - an even count, as the cache's index keeps a name, so a name with a lone surrogate (which UTF-8 cannot carry) names the same body on both sides:

| Op | Code | a | b | c | name |
| --- | ---: | --- | --- | --- | --- |
| reserve | 1 | length | the identity it is made for, 0 for none | flags | the body's |
| raise | 2 | 0 | | | the body's |
| drop | 3 | | | | the body's |
| own | 4 | | | | the kind of names |
| release | 5 | bodies held | | | the owner's prefix |
| room | 6 | units of 4 KiB wanted ([account](account.md)) | | | none |
| evict | 7 | the page's place in the pages shared, in grains of 512 bytes (`placeWord`) | its length | flags: 0, or 8 for this run only | the page's |
| restore | 8 | the place it is read to, in grains | its length | | the body's |
| cool | 9 | | | | the body's: cold now (`coolNow`) |
| drop under | 10 | | | | a prefix: every body under it goes, whoever put it (`Keeper.release`, a reader's `dropPrefix`) |
| claim | 11 | the identity claiming | | | the name (`Keeper.claim`, a reader's `claim`) |

Reservation flags: the word `reserveFlags` makes, the record's own flags as the Keeper stores them: 1 only copy, 8 on the disk for this run only (`disk: 'run'`), 16 never on the disk (`'never'`), 32 idle `stay`, 64 memory held (`hold`). Any other bit, or 8 and 16 together, is malformed.

An answer is five words, the first its status:

| Status | | Words after |
| ---: | --- | --- |
| 0 | ok | reserve and claim (its segment -1: no room yet): id, segment, place (in the memory, in grains of 512 bytes, so a word reaches 2 TiB: `wordPlace`), mark; own: the prefix's byte count, then its UTF-16 units, as a name goes; release and drop under: bodies, bytes (low, high), waiting |
| 1 | none | reserve or claim refused, why in the first word after and, for busy, the holds that keep it so in the second (-1 where something passes by itself) (negated: 1 too large, 2 no record, 3 busy, 4 the disk refused, 5 nothing can leave, 6 no pack open yet, 7 the name being made, 8 a body there, 9 its identity said gone before the grant, 10 the memory's room held by others' takes; [Urgent room](cache.md#urgent-room)), raise false (refused for room, why in the first word after and the holds in the second, as a reserve's; 0 where it says nothing), own or release with nothing to give, room none made, evict not out, restore with no body, cool refused |
| -1 | unknown op | the byte count of what is said, then its text, in UTF-8 |
| -2 | malformed | the same: a request shorter than its words, a name of another length than it says or of an odd count of bytes, flags or a disk policy it does not know |
| -3 | failed | the same: the Keeper threw, an owner's request where no owners are served, a page where no pages are shared, a drop under a prefix where the Keeper's side gives no `release`, or a claim where it gives no `claim` |

A page is a range of memory both sides share, not bytes carried: `answerKeeper({ keeper, pages })` names that memory on the keeper's side (a `Uint8Array` over it, or the `WebAssembly.Memory` itself, read as long as it is at each request, so a page past where it was when the keeper was served is reached once it grew), and the client's `evict(name, offset, length, flags)`, `restore(name, offset, length)` and their `evictLater` and `restoreLater` name a range of it by offset and length, a word each. The offset must be a multiple of 512 bytes below 2 TiB, the length from 1 byte to 4 GiB less one. A misaligned offset or either number out of bounds is a `RangeError`. A range past the memory shared is malformed. The keeper's thread writes the page to the disk from where it lies and reads it back there ([Pages](cache.md#pages-put-out-and-read-back)).

Frames of a space go to the run's [page file](cache.md#the-runs-page-file) instead: `answerKeeper({ keeper, pageFile })` serves the one `keeper.openPageFile()` answered, and `client.pageFile` is what `openFrames` takes on the client's thread. A page put out waits 10 s for the keeper's thread: refused then, it stays in memory, and those asked after it are refused at once until that thread answers anything. A read back waits as long as it takes. `client.pageCalls()` counts the pages refused so (`late`), the calls of a second and more (`long`, their `longMs`) and the `longest`, with what it was `of`.

An answer is written within the carrier's slot - a link's `words` times four, a channel's `slotBytes`, which is 20 bytes at least or `serveKeeperChannel` refuses it - so it never fails the serving side: what is said of a failure past the slot is cut there, its start kept (a thrown error's name first) and ` [cut]` after it, as the outcome reaches the asker whole; a name answered past the slot (`own`) is the failure `a name too long to answer`. An unknown op or a malformed request is refused and nothing is done for it; the client throws the failure where it asked. A drop is waited on, so whoever drops a name and asks for it next finds it gone, as on the keeper's own thread. A raise not waited on (`raiseLater`) is sent once for a name while one is in flight for it: a reader missing the same cold body again asks nothing more until it is in. One that fails goes to `onFailure`, by default thrown where nothing catches it; one that fails because the carrier closed is not a failure, since nothing is left to answer.

A name is written without an object of its own; a fixed answer is read where it lies. A blocking reserve writes its answer into the asker's `place` and makes no object; `reserveLater` answers a place of its own (`Int32Array` of `PLACE_WORDS`), as a promise does. A request and its answer lie on a four-byte boundary, as both carriers' slots do. Calls keep the order they were made in over both carriers: a channel full of requests copies a call and sends it when a slot frees, before anything asked after it. A name longer than the carrier holds (a channel's `slotBytes`, or a link's `words` times four, less the five words) is refused by the carrier when it is sent.

## Closing

Closing the channel ends `serveKeeperChannel` for both sides: calls out fail with `ChannelClosed`, and the Keeper's side answers what was asked before. A Keeper's side that gives names to an owner on the far side of a channel lets them go when `ended` settles, where the owner did not release them itself.
