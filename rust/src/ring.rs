/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One side of a ring of records (`ring.js`), over the words both sides have: a place taken,
//! written and given over; a record read where it lies and let go. Nothing is kept between calls:
//! what a side holds is a value its caller has. No call waits: one that finds no room, or no
//! record, says so, and how to wait for either is its caller's.

use super::bell::{sleep_counted, Bell};
use super::words::{add, get, load, notify, set, store, Woken};

const BELL_AT: u32 = 2;
const ROOM_BELL_AT: u32 = 3;
const CLOSED: u32 = 4;
const LAYOUT: u32 = 5;
const CAPACITY: u32 = 6;
const ROOM_WANTED: u32 = 7;
const WRITTEN: u32 = 16;
const READ: u32 = 32;
const ROOM: u32 = 33;
const ROOM_SLEEPS: u32 = 1;
const HEAD_WORDS: u32 = 48;
/// A ring of records, its bodies at multiples of 4; of 8 with `BY_EIGHT`.
const RECORDS: i32 = 0x524e_4707;
const BY_EIGHT: i32 = 0x80;
/// Either side counts in fours of bytes below this.
const COUNTS: u32 = 1 << 30;
/// A length word that says the buffer's tail was skipped, and the flags of a record in parts.
const WRAP: u32 = 0xffff_ffff;
const PART_FLAGS: u32 = 0xe000_0000;

/// A ring by the words it lies at.
#[derive(Clone, Copy)]
pub struct Ring {
    control: u32,
    capacity: u32,
    align: u32,
    bell: Bell,
    room_bell: Option<Bell>,
}

/// Room for one record, held by the writer until `commit`. Dropped, nothing of it was published.
#[derive(Clone, Copy)]
pub struct Room {
    from: u32,
    skip: u32,
    /// The first byte of the record's body, past the ring's first.
    pub at: u32,
    /// The most bytes it may be.
    pub length: u32,
}

/// A record the reader holds where it lies until `release`.
#[derive(Clone, Copy)]
pub struct Record {
    next: u32,
    /// The first byte of its body, past the ring's first.
    pub at: u32,
    pub length: u32,
}

/// Why a side was given nothing.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The writer's: no room now. The reader's: no record yet.
    NotNow,
    Closed,
    /// A record longer than any that fits however the ring is positioned.
    TooLong,
    /// The next record came in parts, which are read by `ring.js`.
    InParts,
}

impl Ring {
    /// The ring whose control words begin at word `control`, or none: no ring of records lies
    /// there, or a bell of it lies in another memory.
    #[inline(always)]
    pub unsafe fn at(control: u32) -> Option<Ring> {
        let layout = load(control + LAYOUT);
        let capacity = load(control + CAPACITY) as u32;
        let (bell, room) = (load(control + BELL_AT), load(control + ROOM_BELL_AT));
        if layout & !BY_EIGHT != RECORDS
            || capacity < 64
            || !capacity.is_power_of_two()
            || bell == 0
            || bell == -1
            || room == -1
        {
            return None;
        }
        Some(Ring {
            control,
            capacity,
            align: if layout & BY_EIGHT != 0 { 8 } else { 4 },
            bell: Bell(bell as u32 - 1),
            room_bell: if room == 0 {
                None
            } else {
                Some(Bell(room as u32 - 1))
            },
        })
    }

    /// The word the ring's bytes begin at.
    pub fn data(self) -> u32 {
        self.control + HEAD_WORDS
    }

    fn lies(self, count: u32) -> u32 {
        (count << 2) & (self.capacity - 1)
    }

    fn aligned(self, length: u32) -> u32 {
        (length + self.align - 1) & !(self.align - 1)
    }

    /// The longest record.
    pub fn most(self) -> u32 {
        self.capacity / 2 - self.align
    }

    /// The reader's doorbell: what it sleeps on where `peek` found no record.
    pub fn bell(self) -> Bell {
        self.bell
    }

    /// Whether either side closed the ring.
    pub unsafe fn closed(self) -> bool {
        load(self.control + CLOSED) != 0
    }

    /// The writer's: room for a record of `length` bytes.
    #[inline(always)]
    pub unsafe fn reserve(self, length: u32) -> Result<Room, Refusal> {
        if self.closed() {
            return Err(Refusal::Closed);
        }
        if length > self.most() {
            return Err(Refusal::TooLong);
        }
        let from = load(self.control + WRITTEN) as u32;
        let held = (from.wrapping_sub(load(self.control + READ) as u32) & (COUNTS - 1)) * 4;
        let tail = self.capacity - self.lies(from);
        let need = self.align + self.aligned(length);
        let skip = if tail < need { tail } else { 0 };
        if skip + need > self.capacity - held {
            return Err(Refusal::NotNow);
        }
        let at = ((self.lies(from) + skip) & (self.capacity - 1)) + self.align;
        Ok(Room {
            from,
            skip,
            at,
            length,
        })
    }

    /// The writer's: the first `length` bytes of `room` published as a record, and the doorbell
    /// rung. `Closed` where the ring was closed by the time it was out: it may not be read.
    #[inline(always)]
    pub unsafe fn commit(self, room: Room, length: u32) -> Result<(), Refusal> {
        if length > room.length {
            return Err(Refusal::TooLong);
        }
        if self.closed() {
            return Err(Refusal::Closed);
        }
        if room.skip > 0 {
            set(self.data() + self.lies(room.from) / 4, WRAP as i32);
        }
        set(self.data() + (room.at - self.align) / 4, length as i32);
        let bytes = room.skip + self.align + self.aligned(length);
        // The record is published by the count, whose store is atomic.
        store(
            self.control + WRITTEN,
            ((room.from + bytes / 4) & (COUNTS - 1)) as i32,
        );
        if self.closed() {
            return Err(Refusal::Closed);
        }
        self.bell.ring();
        Ok(())
    }

    /// The count the reader moves as it frees room: taken before `reserve`, where it may be
    /// waited for.
    pub unsafe fn room_count(self) -> i32 {
        load(self.control + ROOM)
    }

    /// The writer's: sleeps till room was freed, or the ring closed, since `room_count` was `seen`.
    pub unsafe fn wait_room(self, seen: i32, nanoseconds: i64) -> Woken {
        sleep_counted(
            self.control + ROOM,
            self.control + ROOM_SLEEPS,
            seen,
            nanoseconds,
        )
    }

    /// The reader's: the next record, which stays where it lies until `release`.
    #[inline(always)]
    pub unsafe fn peek(self) -> Result<Record, Refusal> {
        loop {
            let read = load(self.control + READ) as u32;
            if read == load(self.control + WRITTEN) as u32 {
                return Err(Refusal::NotNow);
            }
            let at = self.lies(read);
            let length = get(self.data() + at / 4) as u32;
            if length == WRAP {
                self.freed((read + (self.capacity - at) / 4) & (COUNTS - 1));
                continue;
            }
            if length & PART_FLAGS != 0 {
                return Err(Refusal::InParts);
            }
            let bytes = self.align + self.aligned(length);
            return Ok(Record {
                next: (read + bytes / 4) & (COUNTS - 1),
                at: at + self.align,
                length,
            });
        }
    }

    /// The reader's: `record` given back to the writer, which is told where it waits for room.
    #[inline(always)]
    pub unsafe fn release(self, record: Record) {
        self.freed(record.next)
    }

    #[inline(always)]
    unsafe fn freed(self, read: u32) {
        store(self.control + READ, read as i32);
        add(self.control + ROOM, 1);
        if load(self.control + ROOM_SLEEPS) != 0 {
            notify(self.control + ROOM);
        }
        if let Some(bell) = self.room_bell {
            if load(self.control + ROOM_WANTED) != 0 {
                bell.ring();
            }
        }
    }
}
