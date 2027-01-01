/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A body of the cache found and held where it lies (`reader.js`, over the words of `shared.js`).
//! A name's record is found by its units, which lie in the memory; what is found is remembered by
//! its caller, and told again as the body is entered: the record may be another name's by then.

use super::words::{add, compare_exchange, get, load, reaches, set, unit};

/// The root's words.
const TICK: u32 = 1;
const LAYOUT: u32 = 3;
const LET_GO: u32 = 4;
const NAMES_EPOCH: u32 = 5;
const TABLE: u32 = 6;
const TABLE_SLOTS: u32 = 7;
const TABLE_GENERATION: u32 = 8;
const NAMES_AT: u32 = 12;
const RECORDS: u32 = 18 + 64;
const CACHE_LAYOUT: i32 = 0x4343_0d08;
/// A chunk's records, and a record's words.
const CHUNK: u32 = 1 << 12;
const RECORD_WORDS: u32 = 12;
const HASH_A: u32 = 0;
const HASH_B: u32 = 1;
const STATE: u32 = 2;
const OFFSET: u32 = 4;
const LENGTH: u32 = 5;
const USED: u32 = 6;
const NAME: u32 = 7;
const NAME_LENGTH: u32 = 8;
/// A place word counts grains of 512 bytes.
const GRAIN_WORDS: u32 = 128;
const READERS: i32 = 0xff_ffff;
const HOT: i32 = 2;
const COLD: i32 = 3;
const MOVING: i32 = 4;
/// A record no name leads to, its last reader in it.
const RETIRED_LAST: i32 = 5 << 24 | 1;

/// An index by the word its root begins at.
#[derive(Clone, Copy)]
pub struct Index {
    root: u32,
}

/// A name's record as it was found: whose it is as long as the names are not packed.
#[derive(Clone, Copy)]
pub struct Found {
    pub id: u32,
    pub name_at: i32,
    pub name_length: u32,
    pub epoch: i32,
}

/// A body held where it lies until `leave`: its first byte's grain of 512 bytes, and its length.
#[derive(Clone, Copy)]
pub struct Body {
    id: u32,
    pub grain: u32,
    pub length: u32,
}

impl Body {
    /// The word it begins at.
    pub fn word(self) -> u32 {
        self.grain * GRAIN_WORDS
    }
}

/// Why a body is not entered, by the numbers `cache-codes.js` has for it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// On the disk: the keeper brings it back.
    Cold = 1,
    /// The record holds no body of the name any more.
    NotHot = 2,
    /// The keeper is moving it.
    Moving = 3,
    /// The record is another name's by now: find it again.
    Stale = 4,
}

impl Index {
    /// The index whose root begins at word `root`, or none where none lies there.
    pub unsafe fn at(root: u32) -> Option<Index> {
        if get(root + LAYOUT) == CACHE_LAYOUT {
            Some(Index { root })
        } else {
            None
        }
    }

    /// An index known for one: what its caller opened.
    pub fn known(root: u32) -> Index {
        Index { root }
    }

    #[inline(always)]
    unsafe fn chunk(self, id: u32) -> u32 {
        get(self.root + RECORDS + id / CHUNK) as u32 * GRAIN_WORDS
    }

    #[inline(always)]
    unsafe fn record(self, id: u32) -> u32 {
        self.chunk(id) + id % CHUNK * RECORD_WORDS
    }

    /// Whether the record is what was found: read after its state, whose storing published it.
    #[inline(always)]
    unsafe fn holds(self, record: u32, found: Found) -> bool {
        get(record + NAME) == found.name_at
            && get(record + NAME_LENGTH) as u32 == found.name_length
            && get(self.root + NAMES_EPOCH) == found.epoch
    }

    /// The body of a name found, held: its use stamped with the keeper's clock.
    #[inline(always)]
    pub unsafe fn enter(self, found: Found) -> Result<Body, Refusal> {
        let record = self.record(found.id);
        loop {
            let word = load(record + STATE);
            let state = (word >> 24) & 127;
            if state != HOT || word & READERS == READERS {
                return Err(if !self.holds(record, found) {
                    Refusal::Stale
                } else if state == COLD {
                    Refusal::Cold
                } else if state == MOVING {
                    Refusal::Moving
                } else {
                    Refusal::NotHot
                });
            }
            if compare_exchange(record + STATE, word, word + 1) == word {
                break;
            }
        }
        if !self.holds(record, found) {
            self.leave_record(found.id);
            return Err(Refusal::Stale);
        }
        set(record + USED, get(self.root + TICK));
        Ok(Body {
            id: found.id,
            grain: get(record + OFFSET) as u32,
            length: get(record + LENGTH) as u32,
        })
    }

    /// Lets go of a body held.
    pub unsafe fn leave(self, body: Body) {
        self.leave_record(body.id)
    }

    /// The last reader of a record no name leads to lets its room go: its bit, then the count that
    /// sends the keeper to the bits.
    #[inline(always)]
    pub unsafe fn leave_record(self, id: u32) {
        if add(self.record(id) + STATE, -1) == RETIRED_LAST {
            let bits = self.chunk(id) + CHUNK * RECORD_WORDS + id % CHUNK / 32;
            super::words::or(bits, 1 << (id % 32));
            add(self.root + LET_GO, 1);
        }
    }

    /// The record of the name of `length` UTF-16 units that lie from word `name` on.
    #[inline(always)]
    pub unsafe fn find(self, name: u32, length: u32) -> Option<Found> {
        let (mut a, mut b) = (0x811c_9dc5u32, 0x050c_5d1fu32);
        for at in 0..length {
            let its = unit(name, at);
            a = (a ^ its).wrapping_mul(0x0100_0193);
            b = (b ^ (its + at)).wrapping_mul(0x0100_0193);
        }
        loop {
            // An answer holds only from a table and names that did not move while they were read.
            let epoch = load(self.root + NAMES_EPOCH);
            let generation = load(self.root + TABLE_GENERATION);
            if epoch & 1 != 0 {
                super::words::pause();
                continue;
            }
            let found = self.find_in(a as i32, b as i32, name, length, epoch);
            if load(self.root + TABLE_GENERATION) == generation
                && load(self.root + NAMES_EPOCH) == epoch
            {
                return found;
            }
        }
    }

    #[inline(always)]
    unsafe fn find_in(self, a: i32, b: i32, name: u32, length: u32, epoch: i32) -> Option<Found> {
        let table = load(self.root + TABLE) as u32 * GRAIN_WORDS;
        let slots = load(self.root + TABLE_SLOTS) as u32;
        // The place of one table and the slots of another, read as they change, may pass the end.
        if slots == 0 || !reaches(table, slots) {
            return None;
        }
        let mask = slots - 1;
        let mut slot = a as u32 & mask;
        for _ in 0..=mask {
            let entry = load(table + slot);
            slot = (slot + 1) & mask;
            if entry == 0 {
                return None;
            }
            // Below zero a name left it; past the count is no record, in a range given back.
            if entry < 0 || entry > load(self.root) {
                continue;
            }
            let id = entry as u32 - 1;
            let record = self.record(id);
            let name_at = get(record + NAME);
            if get(record + HASH_A) == a
                && get(record + HASH_B) == b
                && get(record + NAME_LENGTH) as u32 == length
                && name_at >= 0
                && self.same_name(name_at as u32, name, length)
            {
                return Some(Found {
                    id,
                    name_at,
                    name_length: length,
                    epoch,
                });
            }
        }
        None
    }

    unsafe fn same_name(self, name_at: u32, name: u32, length: u32) -> bool {
        // A place among names packed since may pass the end: no name, and it is looked up again.
        let names = load(self.root + NAMES_AT) as u32 * GRAIN_WORDS + name_at / 2;
        reaches(names, length / 2 + 1)
            && (0..length).all(|at| unit(names, name_at % 2 + at) == unit(name, at))
    }
}
