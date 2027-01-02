# Memory - one object for a run

A run's shared memory is one object Cellar makes and lays out. The host says how much it wants;
Cellar allocates the `WebAssembly.Memory`, places its own head in it (the threads' identities,
the pages' account with its spaces, the keeper's root, the accounts' words, the small ranges' lists)
and hands the same object to every thread. No host computes an offset in it, and a field added to
the head changes nothing outside Cellar.

```js
// The run's thread: 4 GiB hot, up to 12 GiB committed (8 GiB of it on the disk).
const run = await createMemory({ memory: { hot: 4 * GiB, limit: 12 * GiB }, threads: 64 });
const { link } = await run.attach(worker, { extra: { role: 'decoder' } });

// The worker: the same object, read from the memory itself, and its side of the link.
const here = await joined({ handlers: { decoder: { ring: count=>placeRing(count) } } });
const at = here.place(ringBytes({ capacity: 1 << 16 }));   // a range for a ring, given back by give(at)
const ring = createRingMemory({ memory: here.memory, at, capacity: 1 << 16 });
```

## Hot, limit and space

Four sizes, each saying one thing:

- **`hot`** - the RAM: the pages of the shared `WebAssembly.Memory` the account hands out, what is
  resident. Up to what the engine makes: the memory's addresses are `hot` and `reserve`, past 4 GiB
  of them it is a 64-bit one (memory64), at or under 4 GiB a 32-bit one. The kind follows the size: a 64-bit
  memory under 4 GiB buys nothing, and there is no separate flag.
- **`reserve`** - address room past the RAM, 0 by default: where a place `reaching` lies, charged
  a page of the RAM as each of its pages is reached ([Places charged as reached](#places-charged-as-reached)).
  `hot` and `reserve` together are up to 2 TiB of addresses, the farthest a word of Cellar's names
  (a place in grains of 512 bytes; a page's number, an account's units and a frame's page reach
  further), and up to what the engine makes of a memory64 ([The engine's bound](#the-engines-bound)).
  Room nothing reached costs addresses only: no page of the account and nothing resident.
- **`whole`** - the memory made as long as it may ever be, hot RAM and reserve, and never grown; false by
  default. JavaScriptCore writes every page a shared memory grows by, and none of one made at its length: in
  Safari 1,024 MiB grown to took 984 MB and made whole 22. The pages the run writes are as many either way.
  Where the engine refuses the length the memory grows as any, said on the console.
- **`cacheFloor`** - the bytes of the hot RAM that are the cache's whatever a program wants, 0 by default, in
  whole pages, half the RAM at the most. While the cache holds fewer, no other take has the pages it lacks: a
  program that keeps the RAM full goes over its own frames that much sooner, and a body that comes later has its
  room at once, waiting for nobody. The cache gives a demand only what it holds past the floor. The commit limit
  is less by it from the start. Without a page file a program has that much less for good, and nothing it holds
  can go to the disk for it, so a host gives a floor where there is a disk. `pages.figures()` says the `floor`,
  the pages `cached`, those it lacks (`floorLacks`), and how many takes had none for it (`floorStops`).
- **`resident`** - how much of the hot RAM lies in memory at once, all of it by default. A `WebAssembly.Memory`
  never gives a page back, so what a run held once its process holds till the end: below `resident` pages are
  taken as they come, past it a want puts out the coldest frames first. It is no wall. The rest of the RAM is let
  out, 4 MiB at a time and for good, where that costs less than waiting: where nothing can go, where a take has
  waited 8 ms, once in 10 seconds where sixteen frames were wanted within 10 seconds of going out (8 MiB
  at the third such time in a row, 16 at each after), and for a body that found no room. So a program whose working set is larger has the memory grow to it, up to `hot`. `pages.heldBack` is
  how many pages are held back still, `pages.more(count)` lets some out. `pages.figures().letOut`
  says why they were, in that order (`refused`, `stood`, `soon`, `body`), in which half minute of the run and how many. The limit is as without it.
- **`window`** - how many bytes of one space's frames have each a place of their own in the RAM, 0 by
  default: `run.window.at` plus the guest address, so code that reads that space adds a constant and looks
  nothing up. The places begin 128 MiB up the RAM (a quarter up one smaller than 512 MiB), the same for every
  run of that size, and are as many as asked for or as the RAM has past there. They are pages like any: others
  take below them first - what never moves has the right of way there, the cache's bodies leaving for it -
  then from the far end of the RAM down, last of all where the space's program lies,
  which grows up from its lowest homes: a ring held for the whole run, a body lent or held is then in no
  frame's way until the program fills the RAM. The memory is soon as long as the RAM for it, its pages
  between untouched. The cache's bodies that lie where a program comes to are
  moved to free places, and cooled where there are none.
- **`limit`** - the commit limit: `hot` plus the page file's room on the disk, as Windows counts
  commit as RAM plus page file. `hot <= limit <= hot + min(2 * hot, half the disk's room)` (in a
  browser, what OPFS has left: `navigator.storage.estimate()`; a host that knows it says
  `diskRoom`; under node, with neither, `3 * hot` for a limit the host gives). `limit` and `diskRoom` are finite numbers, or a `RangeError` names them. A limit not given is that most where the disk's room is known: a page file of
  twice the RAM where the disk has twice that. Half is chosen: the files a program writes and its
  frames share the disk, and a file cannot leave it for a frame, so each has a part; a program on a
  small disk is told a smaller limit from the start. Where it is not known (under node, no `diskRoom`),
  no page file is, and a limit not given is `hot`: the RAM the frames can have, never a promise of
  pages no disk was named to hold. A limit out of the rule is switched to the
  nearest it allows and said once with `console.error`: the run starts, and `run.limit` is what
  it got. `createMemory` answers a promise
  everywhere, so a host's code is one. The keeper's disk budget is `limit - hot`
  (`openKeeper({ diskBytes })`), the frames' first ([The run's page file](cache.md#the-runs-page-file)):
  on a disk with more room than that, told as the page file opens, the cache's packs have what is
  past it, a fifth left to the origin's others. A body that would pass both is counted as `diskFull`.
  A charge the limit refuses has the keeper asked first what its cache may give now, and is tried
  once more: a map, a file's frame made the program's own or filled as such. It waits a second for
  a keeper of another thread at most, and does not where its thread may not wait.
  Within a few pages of the limit a refusal may be for a moment: what the run holds for itself is
  left out of it, and a page another thread took and has not placed yet counts as such. A host that
  would take one refusal for final asks once more on a later turn.
- **a space** - what a program sees: the guest addresses a frame space covers
  ([Frames](frames.md)), up to 2^20 frames (64 GiB), whatever the memory's kind. A space past
  4 GiB needs no memory64: only hot RAM past 4 GiB does. A 12 GiB space over 4 GiB of hot RAM is
  the ordinary case - hot frames in pages, cold ones in the page file, a fault bringing back the one
  an access needs.

`hot`, `reserve` and `limit` are rounded up to whole 64 KiB pages, as the head and the pages'
account count them. A value out of its range throws at once, naming the rule and the numbers: `hot`
and `reserve` past 2 TiB together; a `limit` that is not a number. Past what the engine makes, the
engine's refusal is said in its own words.

### The engine's bound

How large a memory64 may be is the engine's, not Cellar's: `createMemory` asks the engine for a
memory of `hot + reserve` at most and, where it refuses, throws a `RangeError` (`memory: this engine
made no shared memory64 of ... bytes, ... at most (...)`) whose message ends with the engine's own
words and whose `cause` is the engine's error - in V8 they name its bound (`value 278528 is above
the upper bound 262144`). Measured 2026-12-13, Node 24.22 (V8 13.6) makes a shared memory64 of up to
262 144 pages, 16 GiB, whatever `--wasm-max-mem-pages` says; Node 26 and Chrome 158 measured the same
on 2026-12-06. A host that must know before it asks reads it from that refusal; nothing in Cellar
holds the number, so an engine that makes more gives a run more with no change here.

## Places charged as reached

A table indexed directly over a space - a translator's flags for every page of a 16 GiB guest
space, 29 MiB of them - is one range, and most of it is never written: a program maps a few
regions of its space. Placed as any range, all of it is the account's from the place. Placed
`reaching`, it is a run of the address room past the RAM, as a system with virtual memory reserves
addresses: its bytes read as zeros and the memory reaches all of it, but it holds no page of the
account until its holder says a part of it is about to be written (`reach(at, from, to)`). Then
each page of that part not reached before is charged one page of the RAM's account, till the range
is given back, by `give`, the thread's `close` or its `gone`. A page reached once is not charged
again, on whatever thread; two threads reaching one page at once charge it once, and one that finds
no free page as the other charges it with the last is not refused. A charge is a number, no page is
named by it: as many of the account's pages may not be taken, whichever they are, so it stands in no
run's way, wherever it was made. What may be taken yet is one word, lowered by a take and raised by
a give with no lock, never too high, and counted again from the pages where it runs out (`H_LEFT`);
with nothing charged it is not read. A run whose pages are free already, but owed to charges, has as
many others put out for it. A charge is made and given back under the account's lock, and a thread
stopped inside either is made good by its `gone`, which counts the charges again. So such a table costs what its writes reach, it stays one range of direct
addresses, and an access looks nothing up: the reach is its holder's, at the moment it maps a
region, not at each access.

Bytes written where nothing was reached are not charged: that is the holder's error, as writing
past a range is. A range given back zeroes, as the next place in the room takes them, only the pages
that were charged; a page never reached was never written and stays untouched. A reach where the
account has no free page throws, as a `place` with no room does, and charges nothing for the page it
stopped at, nor marks it for the next place to zero. `figures().places` counts `runBytes`, the pages charged (a place `reaching`'s as
reached), and `reservedBytes`, the room its places take.


## Room from the frames

A place's run and a reach's page come from the account the frames' spaces take from too, and a
RAM full of frames - cold ones included, that could go to the page file - would refuse them. So
every taker of pages that is not a space takes through one path (`pages.withRoom`): where no page
is free and a space's frames hold pages, a thread that may wait (`mayWait()`) wants a page in the
demand, of which it is the takers' part, and waits on the room bell, serving meanwhile, taking
again each time a page is given ([How a wait for room ends](#how-a-wait-for-room-ends)); then its
part is off the demand, whether it got the page or not. Its take and the message of its refusal are
functions made once and handed the taker's values (`withRoom(wanted, take, refused, a, b)` calls
`take(a, b)`), so a reach or a place makes no closure for them. A space gives for the takers' part past its
share: the run's own memory comes before a frame ([Frames](frames.md#the-frames), several spaces on one account).
On a thread with a page file (a space its host opened there with one, the first such on that
thread's opening of the account), the taker does not wait for any space: it puts the
frames out itself by the run's clock (below), and where no frame of any space can go and no giver
that is no space said it may give, it is refused at once (`'pinned'`) - but where only pins keep a
frame there, which is waited for (below). A thread whose spaces have no
page file puts out clean frames alone, which their source makes again; where only frames that must
be written are left, it is refused at once if no thread of the run has a page file (the account
says so), else it waits for one that has. A run of pages is refused at once on any thread, with frames open
or none, where the spaces' words show no run without a page that cannot leave and the keeper said it
can make none: no space's thread has to wake to say so. So is a page on a
thread with no frames open, where the spaces' words show none that can leave: every one
written, with no page file in the run. Else, on a thread with no space, the pages come at a space's
own next slow path, as a space's giving for the demand does, or from the keeper (below). Refused - no space holds a page and the keeper says none, the thread may not wait, nothing can go, or
no giver made a step in time - the place or reach throws (a `RoomRefused`, a `RangeError` whose `why` says
which: `'none'`, `'cannot-wait'`, `'pinned'`, `'timed-out'`), and leaves no demand behind.

### How a wait for room ends

In one of two ways: a page comes, or those that could give say that none can. How long a giver
takes is no reason: a disk that writes for three seconds gives all the same, where Windows has the
thread wait for it.

- **The want stands while its taker waits.** A giver takes a want off as it gives the page, not as
  it begins to put one out, and the page may go to another; a taker that finds none wants it again.
- **What is on its way is not put out twice.** `pages.coming()` counts the pages waiting for quiet or
  being written in every space, read in the spaces' own words, so a put-out that fails or whose
  thread's end is repaired is out of it at once and the want in force again. A giver puts out what
  is wanted past that. Nobody holds a lock between the look and the put-out: threads that look in
  the same instant may each put out for the same wants, so the most past them is the wants once
  more for each such thread; a keeper gives page by page, by whole segments for a run.
- **A caller's own time comes first**: `withRoom(..., until)` answers by it, for one page or many,
  whoever is at it. An urgent reserve's second is such a time.
- **The thread that sleeps with the keeper puts out frames for a run too.** A keeper may choose a run
  of bodies and frames together; where its thread sleeps in some other wait, outside every section,
  nobody else may come to put those frames out, so it does as it answers for the keeper.
- **A run whose frames do not come is the keeper's.** Chosen of frames that make no step for 50 ms
  - their space's thread inside its section, or waiting for the asker - it is left to the keeper, to
  make of its bodies alone. It says none, or half a second goes by: the spaces choose again. Not
  while a frame is being written, which a slow disk may take long over.
- **The clock runs from a giver's last step**, not from the ask: a page given back, a frame or, by
  a keeper that may give, a body written. With no giver known to be at it the taker waits a second
  past the last step (a thread's end is one, as it gives back what it held), 30 s where one is: a
  page on its way in any space, a keeper that says it may give (`pages.spare()`) and whose thread
  lives. One long write makes no step it could write down, so it cannot be told
  from a hung one: 30 s, as long as a fault waits for another thread's write of a frame, is its
  bound. So the clock finds a giver that stopped. One said gone (`gone`) counts for
  nothing from then on. The refusal is `'timed-out'`, and its words
  say how long it waited, when a giver last made a step, and the pages wanted, on their way and that
  the keeper may give at that moment.
  But a wait in which givers took steps and none brought its page ends 5 s after its ask, as a
  run's does: what they gave went elsewhere, or was the taker's own put-outs.
- **A taker refused keeps its place for a second.** Asked again by the same thread within it, a wait
  goes before those of the takers that came after the first ask.
- **A pin is waited for a second.** Pins are held for a copy or a draw and end by themselves, and a
  taker refused does not ask again: a program's call or access fails. So where a page or a run would
  come but for frames pinned, any of the three - a thread with frames, one with none, a run's asker -
  looks again after 2 ms, 4 and so on to 50, for a second from its ask, and is refused (`'pinned'`)
  then. A map or a fault of a space's own is `failed` at once still, every frame pinned.
- **What waits for this thread does not come to it.** A put-out waits for every section entered
  before it. A thread that asks from inside a section of a space would wait for itself, so its own
  look puts out no frame of that space and counts none that is on its way there: with nothing else
  to give it is refused at once. And a want is left to what is on its way for one look, 50 ms: past
  it the keeper is asked all the same (`Pages.late`), so a long section holds up no page the
  keeper has.
- **More than a page is told no sooner.** A fault has nothing but its page to go on with. A run's
  asker, or a heap's growth, is told no and goes on another way, on a thread that may draw frames:
  its bound is 5 s, not 30, and a run's whole wait ends in it. A run counts only the steps towards
  itself - its pages chosen and given back, the keeper's writes while it empties segments for it -
  so pages given apart keep no such wait going; with nobody at it, it ends in a second. The frames
  of a space's map lie in no row and are no run (`Pages.apart`): they are waited for as pages.
- **None is an answer.** A keeper that finds nothing to give says so and rings: the taker is refused
  then (`'none'`, `'pinned'`), not when a time is over. One whose first pack is still opening has
  not said it; it answers the want once the pack is open.
- **A taker settles what it put out itself**, every 5 ms while it waits for quiet, as no other
  thread may come by to, and what other spaces have on their way where it has a page file
  (`frames.waitRoom` the same way); a put-out the page file refused is tried again, a second at most.
- **The oldest goes first.** Each waiting taker has a ticket in the account (64 places; one past them
  waits in no order). A page free while takers wait is theirs, the oldest's first: a take of another
  thread finds it taken, and `pages.free()` does not count it to that thread. A run is asked for the
  oldest taker that waits for one, and stays its asker's while it waits, however slowly it is made.

A take where nobody waits pays one load for this.

### The run's clock

A thread short of pages is answered by the run as a whole, as the Windows memory manager trims any
process's working set, not only by the space that holds the pages at its own next slow path - a
space whose threads all sleep, or that sits on the waiter's own thread, would never give, and the
wait would have no end but a timeout. Each space records where its head lies on the account, by its
place, and its head records where its table, null frame, base, quiet's words and
the prefix of its names lie; a frame's page names the space that holds it (`framedBy(place)`). So any thread opens any space by its place alone (`openFrames({ pages, space,
pageFile })`, through the one opening path, quiet opened for tickets alone), and one clock walks the
account's pages from a hand of its own, a count in the account's head: a frame of whichever space it meets is looked
at under that space's lock by that space's own look - trimmed at a first lap, put out at a second, at
once at a third - and put out by the same put-out its own clock makes (`beginEvict`, written once
quiet through the asking thread's page file, under the space's own names). A space's lock and its
frames' states keep its own faults and maps safe from a put-out by any thread, as from its own
threads. A space short of pages runs it once its own clock found nothing, or first, where it has 16 frames
or fewer and the others hold more than it (`othersPutOut`); a taker
that is no space runs it through the way its thread's page file gives, and makes a run asked of every space's frames at once,
reading their words (`runFor` over every space, refused for all at once where none can be made).
Where the asking thread has no page file and only frames that must be written could go, the map is
`failed` at once (`noPageFile`); where nothing of any space can go (every frame pinned or busy, and
no giver that is no space said it may give: `pages.spare()`), `failed` at once (`refused`), never a
wait. A space's own clock, its own slow path and a take with nothing asked cost what they did: the
run's clock runs only past them.

### The keeper, a giver to the same want

The cache's cold bodies give pages to the same want as the frames, by one mechanism: a keeper over
the run's pages (`pageArena`) reads the account's demand and a run asked that no space chose yet at
each `sweep` (`Arena.wanted`), and where any is, gives the pages no body lies in, then cools bodies
by its own rules, the least recently read first and each with those that share its pages, until the
pages given back are as many as wanted: the way its own budget's room is made (`coolFor`, one loop for both). Those it gave are taken off the demand and the room bell rung (`Arena.gave`, the keeper's
`figures().gaveForDemand`); its bodies read back from the disk at their next read. After each sweep
it says what it may give the next time (`Arena.spare`, `pages.spare()`): its segments' pages, held
memory's not - none where it was asked and gave less, until what it holds changes - and between
sweeps adds every page it takes, so bodies put since the last sweep are said too. The number is
advisory, not a promise: what the next sweep gives may be less. A space short of
pages whose run's clock found nothing to put out, or a taker that is no space, wants of it while
that word says it may give - `later` meanwhile - and is refused at once where it says none.
Each rise of the want - a space's demand, a taker's, a run asked - moves a word of the account and
wakes the keeper (`Arena.onWanted`): it answers on its thread's event loop the turn after, and inside
any blocking wait of its thread (a server of its waits, `serveWhileWaiting`, watching that word),
whatever thread wants. A wait for room on the keeper's own thread asks it itself, before it sleeps:
a request answered inside another wait of that thread, where no server runs again, is given its room
too. So a thread short of pages is answered in the turn of the keeper's thread,
not at its next sweep, a second apart. Where the platform
has no `Atomics.waitAsync`, only the sweep and the waits answer.

### Tried for room, and dropped

Measured 2026-12-22 on Node 24.22 with a program larger than the RAM beside a reader of the cache
(`room-wait.itest.js`):

- **A raise the memory refused asks the spaces for its room as a run**, as the index asks its own.
  It holds the one run asked at a time: other askers waited their second, and a frame put out for it
  could need a name the index had no range for, each waiting for the other.
- **A thread puts out its own frames before the keeper is woken.** The cache then gave nothing: with
  40 KiB bodies it held 822 pages of 1024, and the program made 4 times fewer faults (30 000 against
  134 000 in 3 s).
- **The coldest page of the cache given where it lay unused longer than a frame does.** By the
  keeper's turn the want was met already, so the rule never ran; the build it was tried in stalled
  for 16 s once, a cause not found.

What stays open: nothing weighs the cache against the frames on purpose. How far a cache shrinks
follows from the wants, and from whole segments going for runs.

### Tried for a shorter memory beside a window, and dropped

What is no program's lies at the far end of the RAM, so a run with homes has a memory as long as its RAM
soon, touched or not. Three nearer places were built and measured (December 2026, Node 24, one thread): a bottle of
2 GiB, a program that commits 330, 600 or 1,200 MiB over a cache of 350 MiB with 270 bodies out on loan, 16 to 30
held and a host's 85 MiB of tables. For each: frames not at home a second after the last commit / maps that
waited for a home / the memory's length in MiB.

| Where | 330 MiB | 600 MiB | 1,200 MiB | Longest map |
| --- | --- | --- | --- | --- |
| what can move right past the program, moving on as it grows | 188 / 426 / 821 | 213 / 1,780 / 1,112 | 615 / 3,286 / 1,672 | 37 ms |
| all a quarter of the RAM past it | 0 / 0 / 1,239 | 971 / 1,057 / 1,515 | 523 / 1,937 / 2,048 | 53 ms |
| all half the RAM past it | 0 / 0 / 1,723 | 0 / 0 / 2,011 | 1,057 / 1,052 / 2,048 | 38 ms |
| the far end (kept) | 0 / 0 / 2,040 | 0 / 0 / 2,040 | 0 / 0 / 2,040 | 8 ms |

Whether a body can move is not known as it is laid: it can when it is put, and is lent as the program comes to
it. The pages touched were as many in all four.

### A run of pages

A place's run, a keeper's segment or a range of its index is pages one after another, and pages a
space gives apart do not make one: a RAM with pages 34, 44, 45 and 46 free has no room for a
200 KiB run, however many cold frames go. So a taker that wants more than one page asks the spaces
for the run itself, one run asked on the account at a time, and adds
nothing to the demand. A run is made of the frames of every space that holds its pages, as each
process of a run is a space and their frames lie interleaved: a space places a frame's page as one
of its own (`framedBy(place)` in the account, `pages.framed(page)`), so every
space can tell a page another space's frame holds - which can leave - from one that cannot. A taker
on a thread with a page file makes the run itself from every space's words at once (the run's clock,
above); at their slow paths, the spaces make it as follows, each reading only its own. The first space to look chooses where the run is made: the lowest run, from
the ask's floor on, whose pages are each free, waiting to be given, a frame on its way out, a frame
of this space resident and not pinned, or any other space's frame (`frames.js`'s `runFor`). Every
space that holds a page then looks at that choice: one with a frame there it cannot put out - pinned,
or dirty with no page file - takes the choice back and raises the floor past that page
(`unchooseRun`), so the next choice passes over it; the floor only rises, and as the choice is the
lowest run that can be made, it passes over no run that could. Once every space that holds a page
has looked and found nothing of its own in the way, each puts out its own frames in the
run, as the clock would, counted as `gaveForRun`, and the run is made once all its pages are given
back - none is put out for a run another space's pin then refuses. Once chosen, the run's pages are
kept for it: given back they are free, but no take takes them - not a single page (a fault's), not
an adjacent take, not a run of another length - but a run of exactly them, which lets the ask go;
`free()` does not count them. So a taker asks for what it takes in one range: a keeper's shared
segment whose first body is past a page is one, its room lists then its pages. The slot passes at once, in one
step, to a taker that waits (`withRoom`) from an ask nobody waits for; the one that gave way asks
again. `figures()` counts those (`runsGaveWay`), and the asks let go of past their bound, 0 in a
sound run (`runsOverdue`).

**What a thread keeps from others it lets go of while it waits.** Pages lent to another thread may
come back only by this one's hand: the lends told, the answers read. `run.pages.settledBy(fn)` says
how, once a thread: `fn` is called at each look of every wait for pages in Cellar - a `place`, a
reader's urgent room, `withRoom` - before the pages are asked for again, and answers whether a
reader has pages of this thread's still. Those are waited for 5 s, where a pin nobody lets go of is
given one. It takes no pages itself.

`figures().longWaits` counts the waits of a second and more on every thread, their ms, and of the
longest its pages, its thread and the thread whose section held it (0 for none), each by the place of
its identity.

**No two that wait wait for each other.** A frame leaves once the threads inside a section of its
space have left it, and one that waits for pages in there does not leave. So a taker that waits says
which space it is inside a section of, and nothing is put out for another's want there: neither a
page nor a run is chosen over its frames, and what is on its way there is not counted on. Where
nothing else is left, a taker outside every section waits, as nobody waits for it, and lets those
inside ask first. One inside waits too, for as long as any of those inside has pages coming: that one gets
them, leaves, and lets the others go on. Where none has, they wait for each other in a circle, and
only its bound would end it: a run's asker is refused at once (`apart`), and a page's (`pinned`) but
the oldest, which has the frames the others leave. `withRoom` throws a refusal once and does not ask
again: a host refused inside a section leaves it, where it may, and asks again.

**A written frame goes aside before it goes out.** Where as many pages are free as the run is long, only
apart from each other, a written frame in its way is moved: unmapped, copied to a page free outside the
run once no thread can be reading it, and mapped there. So a run is made in a RAM with room for it with no
page file at all, and with one a copy of 64 KiB takes the place of a write and a read. Pages given back that
still wait for a reader count as free. A frame pinned stays, and one touched on its way stays where it was
and is moved after. In a space with a window a frame moved lies astray until its home is free again
([Frames](frames.md)): code reaches it by the table and not by the one constant, the slower way, for as
long as the run stands there, and it goes home by itself once the run is given back. The run a space makes
is the lowest that can be made, not the one with the fewest frames to move: its choice goes up past a page
found stuck and looks at none below again. `figures().movedAside` counts the frames moved.

An ask is let go of by that take, by its asker (`dropRun`, as
`withRoom` does after its wait), by its asker's `gone`, or, past `ROOM_MS` (a second) from its ask
where its asker does not wait for it, by any thread - an ask after it, or a take that meets its pages: the slot keeps when it was asked
on the one clock every thread reads (`Date.now()`), so an asker that does not take its run (an index
that asked and needs no more names) holds the slot and its pages no longer than a wait would, and a
run asked meanwhile is made, not timed out. In the example, the frame at 47 goes.

Where a space can make no run of that length it refuses the ask, once, saying why: `RUN_PINNED`,
every run crosses a frame pinned there (its own, or a page another space's pin raised the floor
past); `RUN_APART`, every one crosses a page that cannot leave (a page placed by another than the
frames - a place, the keeper's index, a space's state page - or a dirty frame with no page file).
The spaces count the keeper's pages as ones that cannot leave, so the keeper answers a run no space
chose for itself: it looks for pages in a row that are free or of segments whose every body can
leave (`Arena.runOver`), as few of its own as can be, lets those segments go and chooses the run for
its asker. Where there is no such row it says so for that run and lets nothing go: bodies a page
each, with others' pages between, would empty the cache and make none. A row partly of frames and
partly of the keeper's segments is made by both: the keeper chooses the one with the fewest pages that
have to go. Once every space that holds a page refused the
run and the keeper has nothing or said it can make none, `withRoom` throws (`'apart'` at once,
`'pinned'` once no pin ended within a second, the causes in its words); where the pages free, the frames' and the keeper's together are fewer than the run, at
once too (`'short'`). Each is a `NoRoom` of `'nothing'` with those words for an urgent reserve. A
run is made, or refused, once every space that holds a page answers: a space whose threads all sleep
answers nothing, and the run ends at its bound. A run asked while another's is waits for that one to
be let go of, its refusal on a timeout saying so.

The keeper is such a taker too, and its arena does not wait inside it: it makes room from its own
bodies first, and its thread serves the page file the frames write out to, so a wait inside a
reserve would meet the space's put-outs arriving at a half-done reserve. A range the memory
refuses it - a segment, or its index grown - is a refusal that says the room is held (`'held'`,
with the bytes refused). An urgent reserve's reader (`run.reader`, which hands it the account)
asks the spaces for those pages through `withRoom` outside the keeper, the keeper asked again at
each ring of the room bell: the space puts its coldest frames out through the keeper, served by
the wait's hook between the keeper's calls, and the reserve is granted. Where the spaces give
none in time, none holds a page, or the thread may not wait, it throws `NoRoom` (`'held'`,
`'nothing'`, `'cannot-wait'`) with withRoom's words in its detail ([Urgent room](cache.md#urgent-room)).
A segment is a run of pages, asked as one ([A run of pages](#a-run-of-pages)). The keeper's index
grows in the same RAM, and ahead of need, as a page put out cannot wait for it inside a space's
give: its first chunk of records is taken at open, and each part takes its next range while room
is left - the records their next chunk (4096 records, a run of pages) once half of the last is
left, the names a room twice as large once a quarter of theirs is, the table twice the slots at
half full - asked again at each name while the memory refuses, the room left serving meanwhile.
A range the memory refuses the index is asked of the spaces as a run (`Arena.ask`), not waited
for: in a RAM the frames fill, a page is free only for the moment between a put-out and the next
fault's take, which no index growth meets, so without the ask the index never grew and a put-out
of a new name was refused once the margin ran out (the table's 1024 first slots: 1023 pages out).
Asked, the spaces put frames out to make the run at their next slow path, the margin serving those
put-outs' names, and the next name finds the run made and kept for it. A range taken lets the ask
go. Where the spaces refuse it, `keeper.figures().indexRefused` says why, in their words (null
since a range was taken), and only once the margin runs out too is a put-out of a new name refused -
`evict` answers false and the space counts it (`evictFailed`), the frame kept where it was.

## Commit

A frame is charged against `limit` when it becomes backed - mapped or given a source, all the
frames of the call at once, before any has a page - and the charge is released when it is unmapped
or its space ends; a fault never charges, as the frame it brings a page to was charged when it was
backed. The account keeps each space's charge beside its word and the limit (`H_COMMIT_LIMIT`, in
frames) in its head; its own charge is the spaces' summed, and a charge given back is one step on its
space's word, with no lock ([Commit](frames.md#commit)). A
frame on the disk still counts: that is what the limit is for. `discard` and `offer` keep the
charge, as `MEM_RESET` keeps commit: the frame stays backed, only its contents may go. A map or a
source that would pass the limit answers `failed`, counted as `overCommit`, and maps nothing. A map
`deferred` charges its frames the same and gives each its page at its first access ([Commit](frames.md#commit),
where it says how far the charge makes that page's room and where it cannot).
The pages the run holds for itself are left out of the limit at each charge ([Commit](frames.md#commit)).
`figures()` reports committed against the limit: `commit.committed` is the pages' account's
charge, in bytes.

## A view across growth

Call `run.bytes(end)` to read from byte zero through byte `end - 1`.
Keep the returned `Uint8Array`. The first call opts this memory handle into
`toResizableBuffer()` where available. Its shared buffer grows with the
memory and views made without a length track growth, including growth by
another handle. Earlier fixed views keep their old length. The change to
`memory.buffer` is visible to other users of this handle. Grow memory through
the account as usual.

[MDN compatibility data](https://github.com/mdn/browser-compat-data/blob/main/webassembly/api/Memory.json)
lists Node 26 and Chrome 144 as the first versions with this method.
On older engines keep the result of `run.bytes(end)` each time the required
end grows. It uses `viewReaching` and replaces a short view only when needed.
Without an end the call returns the cached view, which may be short on those
engines. An end past the memory throws `RangeError`. A view keeps no range
alive. Observe the holder's pin or quiet rule before accessing its bytes.

## A copy across growth

A shared memory answers a new `SharedArrayBuffer` after each grow, so views made
before and after a grow (a ring placed early, a room held later) lie in two buffers,
and a copy between them used to need a view of the part. `copyWithinRun(into, at,
source, from, length)` copies within the run's memory where both views lie in it,
whichever of its buffers each was made over: one `copyWithin` over the longer buffer,
which holds both, and no view made after a buffer's first sight. It answers false and
copies nothing where either view is of another memory or the range passes a view; the
caller copies then. A run's head carries a random 53-bit mark, written as the run is
made, that says which buffers are one memory's: a memory made before it reads as none.
A borrower's copies (`readInto`, `copyInto`) are made the same way, and a run of
64 bytes or fewer byte by byte, so a reader's copy makes no view.

The opt-in above joins the buffers in one, but a WebGPU queue refuses views of a
growable buffer; this copy needs neither.

## The object

`createMemory(options)` on the run's thread and `openMemory(memory)` on every other answer the same
object:

| Name | What it is |
| --- | --- |
| `memory` | The shared `WebAssembly.Memory`, to hand to other threads and to wasm that imports it. |
| `bytes(end)` | A cached view of the shared memory [across growth](#a-view-across-growth). |
| `identity` | This thread's identity; every primitive opened through the object is opened with it, and a primitive opened by hand takes it (`{ identity: run.identity }`), so fence, `gone` and `close` need no wiring. |
| `identities` | The threads' identities: `identities.gone(id)` says a thread gone where no `attach` watches it. |
| `pages` | The pages' account. |
| `arena` | An arena of the pages, for a host's own ranges of whole pages. |
| `hot`, `limit`, `reserve` | The RAM, the commit limit and the address room past the RAM, in bytes, as the head records them. |
| `address` | `'i32'`, or `'i64'` past 4 GiB: the memory's address type in WebAssembly's words, what a module importing it declares. A translator emits its loads and stores with that address type. |
| `entryBytes` | The frame table's entry width over this memory, 4 or 8 - the frames' rule, 4 while every page lies below 4 GiB. A translator's lookup of a guest address loads an entry of that width. |
| `place(bytes)` | (`{ wait: false }`: -1 where there is no room now, with no wait and no throw.) A range of the account for a ring, table, journal, link, channel or doorbell, this thread's. A range of a quarter of the small segment (1 MiB by default, `small`) or less is a span of it ([Spans](spans.md)), their head kept in the memory's head, so small ranges share pages. One of up to 32 KiB the segment has no block for goes into a page of small ranges, taken as the last ones have no block free, any thread's, and given back with its last range (one empty is kept for the next). A larger one is a run of whole pages. A run is recorded by the page it starts - a record for each page of the account and of the room, 12 bytes a 64 KiB page - so runs have no cap but the pages, and a give or a reach finds its run's record by its place. Its bytes are zeros, a range given back and placed again included. The placing thread's `memory.buffer` reaches it, so a view made over it there at once holds; a thread it is handed to by its place makes its view with `bufferReaching(memory, at + bytes)` (or opens the primitive, which does), as that thread may still see the memory as it was before another grew it. Where no run is free and frames hold the RAM, asks them for room and waits ([Room from the frames](#room-from-the-frames)); throws where there is still none. |
| `place(bytes, { reaching: true })` | A run of whole pages in the address room past the RAM (`reserve`), charged nothing until it is reached; see [Places charged as reached](#places-charged-as-reached). Throws where the room has no free run that long. |
| `grow(at, bytes)` | The range at `at` made `bytes` long where it lies, never moved: whoever reads it in place reads it there still, and its bytes past the old end are zeros. A run of whole pages, from the thread that holds it, takes the pages right after it; a small range grows inside the block of the small segment, or small page, it lies in, over grains free ([Spans](spans.md#growing-in-place)). Growing in place depends on the room right after the range being free: where it is held, `grow` throws `NoRoom` (`reason: 'after'`) naming the first page held and by whom (a run of an identity, the keeper, a taker, the small ranges, frames or a host), and changes nothing. So a registry that must grow plans for the refusal: it places a next chunk and links it from the last. A place `reaching`, and a run of spans, do not grow. In a 32-bit memory with no `reserve` this is how a place grows as the run goes. |
| `place(bytes, { name })`, `spans(bytes, { name })` | The same under a name of one to six letters from a to z: what `pages.holderOf(page)` answers of its pages, on any thread. A place of 256 KiB or less that lies among other small ranges has none. |
| `spans(bytes)` | Spans of `bytes` in a run of whole pages of their own, this thread's: byte spans any thread places, gives, lends and takes back, each its owner's, given back at their owner's gone by the memory's own repair ([Spans of a run](#spans-of-a-run)). |
| `growIfRoom(at, bytes)` | `grow`, its refusal an answer: -1, no error made and no message, for a caller that then places the range elsewhere. |
| `spans(bytes, { most })` | Spans that grow: a step of `bytes` now, another as the last has under a quarter left or a place finds no room, `most` bytes at the most. A span never crosses two steps, and one longer than a step has its own. A step empty for 3 s is given back at a later place or give, the first never. The same calls as spans. With `step`, whole pages, runs that grow: the first of the pages `bytes` need, each after it as long as all before it are together, up to `step` bytes, each filled with spans to the end of its last page (4 pages hold 254 976 bytes of them past their head). `figures()` answers `steps`, how many runs of pages the spans lie in now (1 for spans that do not grow), with the bytes of them all and those in use. |
| `spansAt(at)` | The spans `spans(bytes)` placed at `at`, opened on this thread with its identity: the way another thread, handed `at`, reaches them. Throws where no spans' run starts there. |
| `reach(at, from, to)` | Bytes `[from, to)` of a place `reaching` at `at`, about to be written: each of its pages not reached before charged a page of the RAM's account. From any thread that holds the range. Throws where `at` is no such range or the bytes lie outside it, and where the account has still no free page once the frames were asked ([Room from the frames](#room-from-the-frames); the pages before that one charged). |
| `give(at)` | Gives back the range `place` answered, from any live thread: its primitive is closed. `at` names the range until its give: a give of an `at` given already - its place perhaps another range's since - is the caller's error, as a double free is. A thread said gone (fenced) gives nothing: `Fenced`. Throws where none is placed at `at`, and for the run of `spans(bytes)` while another thread holds a span of it (given back by that thread first, or at its gone). A range is always someone's: recorded with its owner before its pages are placed, and given from its last page, so a thread that ends inside a place or a give leaves nothing its `gone` cannot give back. A page of a run a host gave by hand through the pages is not the run's any more and is never given again: `give` clears the record, gives the rest and throws `RunBroken`; a `gone` giving such a run counts it (`figures().places.foreignPages`). A primitive's own close does not give its range back: the range is the object's, given back by `give` or by the thread's `close`, while one placed at a place of the host's own (not from `place`) has none. |
| `account(name, options)` | An account named in `createMemory({ accounts })`, its words in the head, opened as `openAccount(memory, options)` opens one ([Account](account.md)). |
| `openKeeper(options)` | The run's keeper, its code loaded as this is called (where its file does not come the open fails, its claim given back, and may be made again), its readers' entries a thread each, its disk budget `limit - hot`; one a memory, claimed in the head with its opener's id before it is opened, so of two threads opening it one does and the other is refused; its root written there once open, while the claim is still its own, as the page it starts (its arena's ranges are whole pages), so a root anywhere in the memory reads back as a root. The keeper takes its memory through an arena of its own, its pages placed with a mark no other keeper of the memory has; its `close()` - the host's, or the object's at its close - gives back every page it held while its root still keeps any other keeper from opening, then clears the root: a new `openKeeper` starts from the same free pages. It closes in two steps, each once: the keeper's own close (its disk, its side on this thread), then its place in the memory given back (its pages, then its root); a step that throws - its place's give meeting the places' lock held by a live thread (`LockHeld`) - stops the close there, naming the step, and the next close, the host's or the object's, resumes at it, so a keeper whose close failed is opened again once a close has ended it. A close after both answers what the keeper's own close did and touches nothing. A keeper is ended under the places' lock, and only while its root and its own mark are still those its close or its `gone` read: ended twice, it gives nothing twice, and a keeper opened since is never ended for it. A fenced thread's close changes neither the root nor the pages: the head records the keeper's opener, and its `gone` - or that of an opener that ended without a close, or in the middle of it - gives the pages back and frees the root; a close the fence stopped returns as any close does, its end left to that `gone`. A `gone` ends the keeper's memory, not its disk: what the keeper last saved stays as saved, its files go with its thread, and a keeper opened after reads the disk as a crash leaves it. An opening that fails leaves the word free, and so does the `gone` of an opener that died meanwhile; one whose give back stops (the places' lock held by a live thread) rejects with both failures in one `AggregateError`, and the keeper stays the thread's to close: its next `close()` resumes the end. From its claim on, the keeper is among what the thread opened: a `close()` while it opens stops for it (`still closing`), the open then fails as closed, and the close after it settled ends it; `reader` refuses until the root is there. |
| `reader(calls)` | A reader of that keeper on this thread, with this thread's identity; closed by `close()` where it is still open then. One its holder closes leaves the object at its close: the object neither closes it again nor holds it. |
| `link(end, handlers, options)` | Links in this memory use its arena for oversized records by default, including both ends of an attachment. An explicit arena overrides it. Links in other memories get no implicit arena. A peer still reading a placed record can make memory.close() report a link still closing. Drain or close the peer, await whenReleased(), then retry close(). A side of a link opened with this thread's identity, on every thread's object, a joined worker's too; closed by `close()` where it is still open then. One let go of - closed (inside its own pump: once that pump has left, `whenReleased`), or ended by the other side - leaves the object: the object neither closes it again nor holds it. |
| `attach(worker, options)`, `leave(worker, { withinMs })`, `end(worker, { withinMs })` | A worker handed its part of the run, let go of to run on in another, or ended; see [Workers](#workers). |
| `givesRoom(pageFile)` | This thread puts out cold frames of the run's spaces itself where a take of its own - a place, a link to a worker - finds no room, though it has no space of frames: the threads that have may all sleep, and it would wait for them a second and be refused. Asked for once a thread. `pageFile`: its way to the page file; none, only frames with nothing to write go. |
| `spaceOf(at)`, `endSpace(space, { threads, pageFile, withinMs })` | A space's number while it stands, by where its head lies (-1: none), and the space ended from outside once every thread of it has ended without ending it, a killed process's: its frames' pages, its commit and its copies in the page file given back. `threads`: its threads nobody said gone, as workers of the worker terminated. `false` where it had ended already; a promise refused where something still holds it after `withinMs` (10 s). |
| `figures()` | One report for the whole memory: sizes, pages, commit, identities, places (`runs`, of them `spans` the runs of spans, `runBytes`, `reservedBytes`, `small` with its `pages` past the segment, runs too, `foreignPages`), accounts, keeper, workers. |
| `close()` | Ends the workers attached here (each as its own end would), closes what this thread opened through the object, gives back every range it placed - those a primitive opened by hand lives in included - ends its pages' opening, then parts its identity: steps in that order, each done once. An attach still waiting fails as ended. A step that throws stops the close there and throws, naming the step (`a close stopped at giving back its ranges, resumed by the next close`, the failure as its `cause`): the thread is closed meanwhile (`place` and the rest throw), and the next `close()` resumes at that step - so a thread parts only once every range it holds is given back, and a range a worker's repair has not finished with is never given back. A step over many - the workers, what the thread opened - runs for every one whatever another throws and is done once none is left: a worker's end not done (its repair met a lock held), what did not close, a link closed inside its own pump (this close made in one of its handlers; finished as the pump leaves, `whenReleased`), or a keeper being opened (until its open settles) stops it, and the next close resumes those alone; a worker's end made inside its own link's handler gives the link's range back once that pump has left. The thread's own `Fenced` ends its step alone, a fenced thread's close goes on to the end: a fenced thread changes nothing more, its `gone` gives its ranges and pages back. A primitive opened by hand with `{ identity: run.identity }` is its opener's to close first: its range goes back at close, and parting drops its repair, and the close that parts answers how many such repairs it dropped (0 where none, and 0 for a close done before) - a host that sees more than 0 left a primitive open whose pages and tables now have no repair. After it, `place`, `give`, `link`, `attach` and `openKeeper` throw: the thread closed it. |

`openMemory` refuses a memory whose head is not Cellar's or is of another layout, naming both. Every
thread of a run uses the same version of Cellar.

A thread said gone - by its `attach`, or by `identities.gone(id)` - has every range it placed given
back by the repair the object gives its identity, and the places' lock broken where it held it.

## Spans of a run

`run.spans(bytes)` places spans in a run of whole pages of their own ([Spans](spans.md)) and records the run as spans, so the memory's repair - the one that gives back a gone thread's ranges, run on any thread that holds the object - visits them too: the small ranges, then every spans' run, each span of the gone thread given back or returned to its lender. A spans' run is its placer's; at its placer's gone or close it is held on by a live thread that holds a span of it - a borrower among them, so a span lent to another thread outlives its lender - and given back once no live thread holds one. Spans opened by hand in a range of the memory (`openSpans`) are repaired by their opening's own repair, as any primitive's.

## Workers

A host never writes a handshake. `run.attach(worker, { extra, transfer, link, handlers, calls })` takes a
place in the identities for the worker, places a link between this thread and it in the memory
(`place` and `createLinkMemory`, as any host would), and posts one message with the memory, that
place and `extra`, moving what `transfer` lists (ports `extra` holds) with it rather than cloning
it; its key (`@bottlify/cellar attach`) is no host's. In the worker,
`await joined({ handlers, calls })` takes that message, opens the memory with the place taken for
it, opens its side of the link, and rings a word of the head that `attach` waits on - a word, not a
reply, so nothing in the host's messages answers for it. `attach` answers `{ id, link }`: the
worker's id and this thread's side of the link; `here.parent` is the worker's, and `here.extra`
what the host sent. From then on the two talk over the link (value calls and word calls, [Link](link.md));
the message `attach` posts is the only one the program sends. `here.link` stays the method that
opens a side of a link, as on every thread's object: the worker opens links of its own and attaches
workers of its own, each over a link `attach` opens.

`joined()` listens for that message only, and lets every other message go to the host's own
listeners as though it were not there, in order. The attach message reaches none added after
`joined()` is called, so a worker calls `joined()` before it adds its own; a listener added before it
sees one message with that key. A worker no run attached waits `timeoutMs` (30 s by default) and
throws, naming what it waited for. Under node, a worker's port starts when a listener is added, so a
host message posted before `attach` reaches a listener added in the same turn as `joined()`, and is
lost to one added later.

`attach` watches the worker's end: node's `exit` and `error` events, a browser's `error` event. On an
end it says the worker gone (`identities.gone`: fenced, the bounded wait, the repairs), closes the
link and gives its range back, in that order and each once: a step that fails (a repair that meets a
lock held by a live thread, `LockHeld`) stops the end there - the range is never given back before
the repair of the thread that held it - and the worker stays attached, its end resumed at that step by
the next one (`run.end(worker)`, the memory's `close()`), which removes it once every step is done. An
event's listener has no caller, so a step that failed there is said with `console.error`, and
`run.end(worker)` throws it; a browser worker that errs is terminated as well, as a fenced worker
is of no use. A browser has no event for a worker that ended otherwise, so a host there ends one with
`run.end(worker)`, which terminates it and says it gone - the one way a browser knows. `terminate()`
answers there before the thread has stopped, and one that computes writes on (16 ms in WebKit, 2 s in
Chromium), so what it had is given back only once it is gone: a joined worker holds a lock of the
browser's (`navigator.locks`) for its life, and `end` waits for that lock, 10 s at the most
(`withinMs`), then throws `ThreadRunsOn`, and what the worker had stays its own till its thread stops:
in WebKit one in an endless loop of wasm never did. Where there are no locks it waits 5 s. The
memory's `close()` does not wait. After a bare
`worker.terminate()` there nothing here has heard of it: this side of its link stands, a `link.serve()`
under way goes on serving, and with it the run's memory is held, until `run.end(worker)` or the memory's
`close()` closes the link and that `serve()` settles. `attach`
throws for a worker attached already, and where the worker ends, or does not join in `timeoutMs`,
first; whatever it took before a throw - the place, the link's range, the listeners - its `end`
gives back, as at the worker's end. A worker whose `joined()` fails after it opened the memory
closes what it opened, its place given back at once; where that close stops (a lock a live thread
holds), `joined()` rejects with both failures in one `AggregateError`, and the worker's end gives
back the rest. A primitive one thread places and another
opens is handed by its place over the link: a ring is opened from it with
`ringMemoryAt(memory, at)`, and a link with `linkMemoryAt(memory, at)` - so two workers the run
attached talk over a link a third made, with no message between them.

A worker may outlive a run - one a page's canvas was handed to for good, one whose code is dear to
start. `await run.leave(worker)` asks it to close its part: `joined({ left })`'s `left` is called there
and waited for, then its `close()` is made, tried again while time is left. `null` says it is out: its
place free, its link's range given back, its thread running. Nothing is mended after it, as
after one that ended: a space of frames is mended by a walk of every page of the RAM, on the thread
that asks, so a worker ended on purpose leaves first. A text says what is open still - `an end
of a lending not closed` - or that it did not answer in `withinMs`; it is attached still, and is asked
again once that is cured, or ended. A close that stopped part way leaves its object half closed: `place`
and the rest throw from then on, so there is nothing for it in this run but to leave or be ended. In
`left` the host

- ends every wait on a bell of that memory, `waitAsync` too: one asleep keeps the memory from being
  collected, and a thread asleep in a blocking wait does not hear the ask at all;
- reads the lends it began to their end, and closes the ends of rings, lendings, journals and spaces
  it opened by hand. One opened with no identity Cellar does not know of, and cannot name.

The worker calls `joined({ timeoutMs: Infinity })` again for its next run, at any time after it joined
the one before: the two may overlap, each with its own identity and link. Until it left, and nothing
of its own holds a view of it, the old memory stands beside the new.

The primitives still take `{ memory, at }` for a host that places by hand
([Placing a primitive](api.md#placing-a-primitive)); the object is the ordinary way, and uses that
same path underneath.

## Requirements

Node.js 24 or later; in a browser, shared memory (cross-origin isolation), and memory64 only for
`hot` and `reserve` together past 4 GiB - a page or worker without it is refused only when it would make or
open such a memory.
