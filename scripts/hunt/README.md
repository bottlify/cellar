# A hunt, not finished: who writes into a page it no longer holds

Not for `dev`: the hooks in `src/frames.js` (`TRACE`) and `src/keeper.js` (a third argument of
`watchSegments.opened`) are for these scripts alone. Each takes the tree to test first.

- `node scripts/hunt/buddyfuzz.mjs <tree> 300` - random steps of the room lists, whole after each.
- `node scripts/hunt/machine.mjs <tree> 1-100 4000` - one thread: a window, two spaces, a cache; after
  each step the lists, whose each page is, and the bodies read.
- `node scripts/hunt/threads.mjs <tree> 1-100 5000` - three program threads that write inside their
  sections beside the cache; at a failure, the frame's last changes of state.

Open: about once in some hundreds of seeds a frame shows an older copy of its own page (seeds 151 and
795, neither repeats at will). Not known whether the script's disk or the frames do it: the 333 seeds
run with the trace were all whole. Not in it yet: small pages, spans that grow, rings and doorbells,
a thread ended in the midst.
