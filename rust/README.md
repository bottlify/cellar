# The crate

Cellar's words read and written from Rust, over the run's own memory, for a module of WebAssembly that has hot code of its own. It works on the same words as the JavaScript: one thread may use the one and another thread the other, at the same time.

It is `no_std`, with no allocation, no statics and no stack in the memory, so an instance a thread is all it takes. Link it by path, `cellar = { path = "node_modules/@bottlify/cellar/rust" }`, with no features, and build as `scripts/build-rust.mjs` does: the run's memory imported and shared, `+atomics,+bulk-memory`, `core` built for them.

**A place is the number of a 32-bit word**, byte address / 4, in a `u32`: so it reaches 16 GiB whatever an address is. A guest's address is an `f64`. Every call is `unsafe` and trusts its places.

## Bytes of a program's memory

A frame of a program's space lies on any page, and may be on the disk. Hold it before you read or write it, and let it go after.

Once, in JavaScript, on each thread that opens the space: name a place of `TOLD_BYTES` bytes that is this opening's for as long as it lives.

```js
const at = run.place(TOLD_BYTES, { name: 'told' });
frames.tell(at); // or frames.pinByCrate(at), which has this opening's own pins made here too
```

Then, in Rust, on that thread:

```rust
let space = Space::at(at / 4);
match space.hold(address, length) {
    Ok(held) => {
        // `held.bytes` of them, which may be fewer than `length`: those that follow one another.
        // The first is `held.offset` bytes past word `held.word()`.
        space.release(held)?;
    }
    // Nothing was changed: ask JavaScript, and hold again.
    Err(refusal) => return Err(refusal),
}
```

| What `hold` says | What to do |
| --- | --- |
| `Ok(held)`, `held.bytes < length` | Work on those, let go, and hold the rest from `address + held.bytes`. |
| `NotHere` | The frame is on the disk, was never backed, or was only looked at by the clock. `frames.pin(address, length)` in JavaScript brings it back: hold it then, and `frames.release` the pin. |
| `Busy` | Another thread is at the space's words. Hold again, or `frames.pin`, which mends a lock its holder left. |
| `Fenced` | This thread was said gone. It changes nothing more: end. |

`release` may say `Moved`, where a detach moved the frame meanwhile: `frames.release(address, length, epoch)` in JavaScript, with the epoch of the hold. At `Busy` the frame is held still: let go again.

Hold for as long as the bytes are read, not longer: a frame held never leaves for the disk. Never sleep with one held that the thread which wakes you needs put out. A trap lets go of nothing.

`space.touch(address)` is for an access that met a frame marked by the clock: on `Ok` read its entry again and go on.

## A section

`space.enter()` and `space.leave()` are `quiet.enter` and `quiet.leave` of this thread, whose opening is the space's own: what it reads of the frame table between them it may keep until it leaves. Read nothing of the table before, and take nothing of it out. A refusal changed nothing: call JavaScript's `enter`, which says why, or `leave`, which also lets out a thread said gone.

## A body of the cache

`Index::at(root)` opens the cache's index, `root` the word its root begins at (`keeper.shared.root / 4`), `None` where none lies there. `index.find(name, length)` finds a name by its UTF-16 units at word `name`, `index.enter(found)` holds the body where it lies, hot, and `index.leave(body)` lets it go. A `None` or a refusal is for JavaScript's `reader.with`, which reads it off the disk.

## A record for another thread

`Ring::at(control)`: `reserve`, write the bytes, `commit` on one side, and `peek`, read, `release` on the other. `commit` rings the reader's bell.

## Records a program's own code writes

`Tape` reads them where they lie, on one thread, while others write on. A writer takes room by a compare-and-swap of the head, writes, and stores the record's length last, by an atomic store over zeros: two words at least, what it is and its length in bytes, a multiple of 4. `next(from)` is the record there, whole, and `Record.end` where the following begins; `done(to)` says all before it is done with, and answers where to go on from. Say `done` again when there is none to read: with little room left the head then goes back to the start. Four words of the reader's, zeros at first, hold where it is, so that another goes on where one ended.

A place is one word, the bytes written before it since the first, on from 0 past 2^32. `now()` is the place past all there is room taken for, `after(end)` the one past a writer's own record, and `passed(place)` whether the reader is done with all before it: what a record names may be given back, or written over, then. A program's own code asks it by one load: `place - READ` is 0, or more than the tape's bytes. `wait(place, nanoseconds)` sleeps for it.

Records may be read far behind, on a third thread: `whole_from` finds a run of them, whoever does hands it on by any way of its own, and the reader says `read_through(from, to)` once it is done with it. `turn(limit, to)` then says where the next run begins, and keeps `limit`, the writers' word of how many bytes there are: in the next round they write as far as the reader is in the one before. False beside it is no room for the longest record: `moved(seen, nanoseconds)` sleeps till the reader moves. A writer there reads the head and then the limit, one at a time.

## A sleep

`Bell(word)`: take `count()`, look at what you wait for, then `wait(count, nanoseconds)`. What changes it calls `ring()` after. Only in a worker: on a page's own thread a wait is a trap. `bell.rs` wakes a thread asleep in Rust, in `Atomics.wait` and in `Atomics.waitAsync` alike.
