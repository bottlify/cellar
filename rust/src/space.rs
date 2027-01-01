/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A program's bytes read and written where they lie (`frames.js`'s `pin`, `where`, `runEnd` and
//! `release`), for frames that are on their pages. All else is JavaScript's: a frame on the disk,
//! one never backed, one the clock trimmed, a lock held long. A call says so, having changed
//! nothing, and its caller has JavaScript pin the range, after which it holds it from here.

use super::words::{add, compare_exchange, get, load, notify, pause, store};

/// The words of the space's head, by their place from its first.
const LOCK: u32 = 1;
const SLEEPS: u32 = 2;
const PINNED: u32 = 6;
const PINS: u32 = 7;
const TAKEABLE: u32 = 9;
/// A frame's words, and its state's bits (`frame-words.js`).
const PAGE: u32 = 2;
const FRAME_WORDS: u32 = 4;
const CHUNK_SHIFT: u32 = 12;
const KIND: i32 = 15;
const RESIDENT: i32 = 1;
const LENT: i32 = 8;
const OFFERED: i32 = 16;
const LOST: i32 = 32;
const PIN: i32 = 512;
const PIN_SHIFT: u32 = 9;
const MOST_PINS: i32 = i32::MAX >> PIN_SHIFT;
const PAGE_MASK: i32 = (1 << 30) - 1;
/// An entry of the table says its frame was trimmed.
const TRIMMED: i32 = 16;
const PAGE_BYTES: f64 = 65536.0;
const PAGE_WORDS: u32 = 16384;
/// Looks at a lock held around a few stores, before JavaScript is asked, which knows who holds it.
const LOCK_LOOKS: u32 = 2000;

/// Where a space's words lie, as JavaScript told them (`Frames.tell`), and whose opening it is.
#[derive(Clone, Copy)]
pub struct Space {
    told: u32,
}

/// The words told, in their order.
const HEAD: u32 = 0;
const TABLE: u32 = 1;
/// The words of an entry of the table: 1, or 2.
const ENTRY: u32 = 2;
const COUNT: u32 = 3;
const DIRECTORY: u32 = 4;
const EPOCH: u32 = 5;
const COUNTED_PINS: u32 = 6;
const COUNTED_RELEASES: u32 = 7;
const ID: u32 = 8;
const FENCE: u32 = 9;
const MINE: u32 = 10;

/// Bytes held where they lie, until `release`: those from the address asked for that follow one
/// another, which may be fewer than were asked for.
#[derive(Clone, Copy)]
pub struct Held {
    first: u32,
    frames: u32,
    epoch: i32,
    /// The 64 KiB page of the memory the first byte lies in, and where in it.
    pub page: u32,
    pub offset: u32,
    pub bytes: u32,
}

impl Held {
    /// The word the page of the first byte begins at: `offset` bytes before it.
    pub fn word(self) -> u32 {
        self.page * PAGE_WORDS
    }
}

/// Why nothing was done.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// JavaScript's to do: the first frame is not on its page, or looked at anew by the clock.
    NotHere,
    /// The lock was held for all the looks: again, or JavaScript's, which mends one left held.
    Busy,
    /// This thread was said gone: it may change nothing more.
    Fenced,
    /// The frames' pins were moved since (`detach`), or are not there: JavaScript's `release`.
    Moved,
}

impl Space {
    /// The space told of at word `told`.
    pub fn at(told: u32) -> Space {
        Space { told }
    }

    #[inline(always)]
    unsafe fn word(self, which: u32) -> u32 {
        get(self.told + which) as u32
    }

    /// Where a frame's words lie, 0 with none: no frame of its chunk was ever mapped.
    #[inline(always)]
    unsafe fn frame(self, frame: u32) -> u32 {
        let page = load(self.word(DIRECTORY) + (frame >> CHUNK_SHIFT)) as u32;
        if page == 0 {
            0
        } else {
            page * PAGE_WORDS + (frame & ((1 << CHUNK_SHIFT) - 1)) * FRAME_WORDS
        }
    }

    #[inline(always)]
    unsafe fn lock(self) -> Result<(), Refusal> {
        if load(self.word(FENCE)) as u32 != self.word(MINE) {
            return Err(Refusal::Fenced);
        }
        for _ in 0..LOCK_LOOKS {
            if compare_exchange(self.word(HEAD) + LOCK, 0, self.word(ID) as i32) == 0 {
                return Ok(());
            }
            pause();
        }
        Err(Refusal::Busy)
    }

    #[inline(always)]
    unsafe fn unlock(self) {
        // Another's by now where this thread was said gone meanwhile.
        compare_exchange(self.word(HEAD) + LOCK, self.word(ID) as i32, 0);
    }

    /// A frame's pins one more or one fewer, as `setState` writes it: no kind, flag or charge
    /// changes by it, and a page that may hold a clean frame is marked so already.
    #[inline(always)]
    unsafe fn pin(self, at: u32, by: i32) {
        let head = self.word(HEAD);
        let was = load(at);
        let state = was + by * PIN;
        store(at, state);
        add(head + PINS, by);
        if (state >= PIN) != (was >= PIN) {
            add(head + PINNED, by);
            if was & (KIND | OFFERED | LOST) == RESIDENT | OFFERED {
                add(head + TAKEABLE, -by);
            }
        }
        if load(head + SLEEPS) != 0 {
            notify(at);
        }
    }

    /// The bytes from `address` on, `length` at most, held where they lie.
    #[inline(always)]
    pub unsafe fn hold(self, address: f64, length: u32) -> Result<Held, Refusal> {
        let count = self.word(COUNT);
        if !(address >= 0.0) || length == 0 || address >= count as f64 * PAGE_BYTES {
            return Err(Refusal::NotHere);
        }
        let first = (address / PAGE_BYTES) as u32;
        let offset = (address - first as f64 * PAGE_BYTES) as u32;
        let last = ((offset as u64 + length as u64 - 1) >> 16) as u32;
        self.lock()?;
        let mut page = 0;
        let mut frames = 0;
        while frames <= last && first + frames < count {
            let frame = first + frames;
            let at = self.frame(frame);
            let state = if at == 0 { 0 } else { load(at) };
            let kind = state & KIND;
            if kind != RESIDENT && kind != LENT
                || state >> PIN_SHIFT >= MOST_PINS
                || load(self.word(TABLE) + frame * self.word(ENTRY)) & TRIMMED != 0
            {
                break;
            }
            let its = (load(at + PAGE) & PAGE_MASK) as u32;
            if frames == 0 {
                page = its;
            } else if its != page + frames {
                break;
            }
            frames += 1;
        }
        for frame in first..first + frames {
            self.pin(self.frame(frame), 1);
        }
        let epoch = load(self.word(EPOCH));
        self.unlock();
        if frames == 0 {
            return Err(Refusal::NotHere);
        }
        add(self.word(COUNTED_PINS), frames as i32);
        let reach = ((frames as u64) << 16) - offset as u64;
        Ok(Held {
            first,
            frames,
            epoch,
            page,
            offset,
            bytes: reach.min(length as u64) as u32,
        })
    }

    /// Lets go of what `hold` held. `Busy`: it is held still, and let go of by asking again.
    #[inline(always)]
    pub unsafe fn release(self, held: Held) -> Result<(), Refusal> {
        self.lock()?;
        let frames = held.first..held.first + held.frames;
        let there = load(self.word(EPOCH)) == held.epoch
            && frames.clone().all(|frame| {
                let at = self.frame(frame);
                at != 0 && load(at) >= PIN
            });
        if there {
            for frame in frames {
                self.pin(self.frame(frame), -1);
            }
        }
        self.unlock();
        if !there {
            return Err(Refusal::Moved);
        }
        add(self.word(COUNTED_RELEASES), held.frames as i32);
        Ok(())
    }
}
