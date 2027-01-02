/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Records a program's own code writes one after another, read where they lie by one thread while
//! others write on. Who writes takes room by moving the head in one step, and a record's length is
//! its last store, over zeros: so a length read says the record is whole. What was read is made
//! zeros again, and with all read and little room left the head goes back to the start.
//!
//! A place among them is one word: the bytes written before it since the first, past 2^32 on from
//! 0. What a record names may be given back, or written over, once the reader is past the place it
//! was let go of at, which a program's own code finds out by one load and a compare (`passed`).

use super::bell::sleep_counted;
use super::words::{compare_exchange, get, load, notify, pause, store, zero_bytes, Woken};

/// The reader's words: the place it is done up to, the place the head counts from, with its lowest
/// bit set while it starts over, how many sleep on the first, and the bytes made zeros.
pub const MARKS: u32 = 4;
const READ: u32 = 0;
const BASE: u32 = 1;
const SLEEPS: u32 = 2;
const CLEARED: u32 = 3;
const STARTING: i32 = 1;
/// A record's words: what it is, its length in bytes with these two, and then its own.
const LENGTH: u32 = 1;
const LEAST: u32 = 8;
/// What was read is made zeros by so much, not whole in one go.
const CLEARED_AT_ONCE: u32 = 65536;

/// Where the records lie, all but the lengths the numbers of words.
#[derive(Clone, Copy)]
pub struct Tape {
    /// The first record's first word, and how many bytes there are.
    pub data: u32,
    pub bytes: u32,
    /// How many of them the writers took: their word.
    pub head: u32,
    /// `MARKS` words of the reader's, zeros at first.
    pub marks: u32,
    /// The longest record and more: a writer that found no room is always followed by a start over.
    pub slack: u32,
}

/// A record whole, held where it lies until `done`.
#[derive(Clone, Copy)]
pub struct Record {
    /// Its first word, and how many it has.
    pub word: u32,
    pub words: u32,
    /// Where the next begins: what `next` and `done` are asked with.
    pub end: u32,
}

/// Why there is no record.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// None is written whole yet.
    NotNow,
    /// A head that went back, or a length no writer may have written: it reads no further.
    Broken,
}

impl Tape {
    /// How far the reader is: where it goes on from, its own or the one before it's that ended.
    pub unsafe fn read(self) -> u32 {
        load(self.marks + READ).wrapping_sub(load(self.marks + BASE) & !STARTING) as u32
    }

    /// The reader's: the record at byte `from`, the first not read or the end of one (`Record.end`).
    #[inline(always)]
    pub unsafe fn next(self, from: u32) -> Result<Record, Refusal> {
        let head = load(self.head) as u32;
        if head == from {
            return Err(Refusal::NotNow);
        }
        if head < from || head > self.bytes {
            return Err(Refusal::Broken);
        }
        let word = self.data + from / 4;
        let length = load(word + LENGTH) as u32;
        if length == 0 {
            return Err(Refusal::NotNow);
        }
        if length < LEAST || length % 4 != 0 || length > head - from {
            return Err(Refusal::Broken);
        }
        Ok(Record {
            word,
            words: length / 4,
            end: from + length,
        })
    }

    /// The reader's: the byte after the last whole record of those from byte `from` on, one after
    /// another, and whether what follows is broken, not only unwritten.
    #[inline(always)]
    pub unsafe fn whole_from(self, from: u32) -> (u32, bool) {
        let mut at = from;
        loop {
            match self.next(at) {
                Ok(record) => at = record.end,
                Err(why) => return (at, why == Refusal::Broken),
            }
        }
    }

    /// The reader's: all before byte `to` is done with. Where it goes on from: `to`, or the start.
    /// Said again with none to read, before it sleeps: one written since may have filled the rest.
    pub unsafe fn done(self, to: u32) -> u32 {
        let marks = self.marks;
        // Less than it where a head went back, and the reader with it.
        let cleared = (get(marks + CLEARED) as u32).min(to);
        let over = to > self.bytes - self.slack && load(self.head) as u32 == to;
        if over || to - cleared >= CLEARED_AT_ONCE {
            zero_bytes(self.data + cleared / 4, 0, (to - cleared) / 4, 0);
            store(marks + CLEARED, to as i32);
        }
        let base = load(marks + BASE) & !STARTING;
        let place = base.wrapping_add(to as i32);
        store(marks + READ, place);
        let mut at = to;
        if over {
            store(marks + BASE, base | STARTING);
            // From where it was read alone: another may have taken room since, and the next goes on.
            if compare_exchange(self.head, to as i32, 0) == to as i32 {
                store(marks + CLEARED, 0);
                store(marks + BASE, place);
                at = 0;
            } else {
                store(marks + BASE, base);
            }
        }
        if load(marks + SLEEPS) != 0 {
            notify(marks + READ);
        }
        at
    }

    /// The place past every record there is room taken for by now.
    pub unsafe fn now(self) -> u32 {
        loop {
            let base = load(self.marks + BASE);
            let at = load(self.head);
            if base & STARTING == 0 && load(self.marks + BASE) == base {
                return base.wrapping_add(at) as u32;
            }
            pause();
        }
    }

    /// The place past the record of a writer's own, `end` the byte it ends at, asked before the
    /// record is whole: no start over goes by it till then. One under way is waited for, as the
    /// room may be the first of those after it, and what the head counts from not said yet.
    #[inline(always)]
    pub unsafe fn after(self, end: u32) -> u32 {
        loop {
            let base = load(self.marks + BASE);
            if base & STARTING == 0 {
                return base.wrapping_add(end as i32) as u32;
            }
            pause();
        }
    }

    /// Whether the reader is done with all before `place`. One not passed is less than the tape
    /// ahead of it, whatever the count went past since.
    #[inline(always)]
    pub unsafe fn passed(self, place: u32) -> bool {
        let ahead = place.wrapping_sub(load(self.marks + READ) as u32);
        ahead == 0 || ahead > self.bytes
    }

    /// Sleeps till the reader moved on, at most `nanoseconds`, unless it is past `place`: whether
    /// it is. Asked again where not.
    pub unsafe fn wait(self, place: u32, nanoseconds: i64) -> bool {
        // Read before it is asked: a move after this finds the word another, or this one asleep.
        let seen = load(self.marks + READ);
        if self.passed(place) {
            return true;
        }
        sleep_counted(self.marks + READ, self.marks + SLEEPS, seen, nanoseconds) != Woken::TimedOut
            && self.passed(place)
    }

    /// A writer's, as a program's code does it: room for `length` bytes, its first word, or none.
    pub unsafe fn take(self, length: u32) -> Option<u32> {
        loop {
            let head = load(self.head);
            let next = head as u32 + length;
            if next > self.bytes {
                return None;
            }
            if compare_exchange(self.head, head, next as i32) == head {
                return Some(self.data + head as u32 / 4);
            }
        }
    }

    /// And the record there is whole: its length, last.
    pub unsafe fn whole(self, word: u32, length: u32) {
        store(word + LENGTH, length as i32);
    }
}
