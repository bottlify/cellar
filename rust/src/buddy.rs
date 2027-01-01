/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Room in one segment in blocks of a power of two: what `buddy.js` says of it, over the same
//! words. A list is told by the number of its first 32-bit word in the memory (`at`) and its
//! largest order (`top`), so a build for either width of memory takes one form. Offsets and
//! lengths come as the caller has them, in bytes, and go back in grains.
//!
//! In a list another wrote over, what is read may be no grain: a walk answers where it broke,
//! below `BROKEN`, and never goes on by a step that is none.

use super::words::{byte, copy_words, get, set, set_byte};

const GRAIN: f64 = 512.0;
const FREE: i32 = 0x40;
const BODY: i32 = 0x20;
const AWAY: i32 = FREE | BODY;
const ORDER: i32 = 0x1f;
const NONE: i32 = -1;
/// A walk's answer where the list is not whole: this less the grain it broke at.
const BROKEN: i32 = -2;

/// A segment's room, by where its words begin and its largest order.
#[derive(Clone, Copy)]
pub struct Lists {
    pub at: u32,
    pub top: u32,
}

/// The least order whose block holds so many grains.
fn order_of(grains: u32) -> u32 {
    if grains <= 1 {
        0
    } else {
        32 - (grains - 1).leading_zeros()
    }
}

/// The grains a length takes: it is above nothing and within the segment.
fn grains_in(length: f64) -> u32 {
    let whole = (length / GRAIN) as u32;
    whole + (whole as f64 * GRAIN < length) as u32
}

impl Lists {
    fn grains(self) -> u32 {
        1 << self.top
    }
    fn bytes(self) -> f64 {
        self.grains() as f64 * GRAIN
    }
    fn head(self, order: u32) -> u32 {
        self.at + order
    }
    fn tail(self, order: u32) -> u32 {
        self.at + self.top + 1 + order
    }
    fn next(self, grain: u32) -> u32 {
        self.at + 2 * (self.top + 1) + grain
    }
    fn previous(self, grain: u32) -> u32 {
        self.next(grain) + self.grains()
    }
    fn given(self) -> u32 {
        self.previous(0) + self.grains()
    }
    fn used(self) -> u32 {
        self.given() + 1
    }
    fn asked(self) -> u32 {
        self.given() + 2
    }
    fn freed(self) -> u32 {
        self.given() + 3
    }
    fn marks(self) -> u32 {
        self.given() + 4
    }
    unsafe fn mark(self, grain: u32) -> i32 {
        byte(self.marks(), grain)
    }
    unsafe fn set_mark(self, grain: u32, mark: i32) {
        set_byte(self.marks(), grain, mark)
    }

    /// The grain at a byte offset, `NONE` where it is none of this segment's.
    fn grain_at(self, offset: f64) -> i32 {
        if offset >= 0.0 && offset < self.bytes() {
            let grain = (offset / GRAIN) as u32;
            if grain as f64 * GRAIN == offset {
                return grain as i32;
            }
        }
        NONE
    }

    unsafe fn add_free(self, order: u32, start: u32) {
        self.set_mark(start, FREE | order as i32);
        if order as i32 > get(self.freed()) {
            set(self.freed(), order as i32);
        }
        let last = get(self.tail(order));
        set(self.next(start), NONE);
        set(self.previous(start), last);
        if last >= 0 {
            set(self.next(last as u32), start as i32);
        } else {
            set(self.head(order), start as i32);
        }
        set(self.tail(order), start as i32);
    }

    unsafe fn take_free(self, start: u32) {
        let order = (self.mark(start) & ORDER) as u32;
        let next = get(self.next(start));
        let previous = get(self.previous(start));
        self.set_mark(start, NONE);
        if previous >= 0 {
            set(self.next(previous as u32), next);
        } else {
            set(self.head(order), next);
        }
        if next >= 0 {
            set(self.previous(next as u32), previous);
        } else {
            set(self.tail(order), previous);
        }
    }

    unsafe fn join(self, mut order: u32, mut start: u32) {
        while order < self.top {
            let twin = start ^ (1 << order);
            if self.mark(twin) != FREE | order as i32 {
                break;
            }
            self.take_free(twin);
            start = start.min(twin);
            order += 1;
        }
        self.add_free(order, start);
    }

    /// The order of the free block that holds the one of `order` at `start`, past `top` with none.
    unsafe fn free_around(self, start: u32, order: u32) -> u32 {
        let mut at = order;
        while at <= self.top && self.mark(start & !((1 << at) - 1)) != FREE | at as i32 {
            at += 1;
        }
        at
    }

    unsafe fn split_to(self, start: u32, mut at: u32, order: u32) {
        let mut block = start & !((1 << at) - 1);
        self.take_free(block);
        while at > order {
            at -= 1;
            let upper = block + (1 << at);
            self.add_free(at, if start >= upper { block } else { upper });
            if start >= upper {
                block = upper;
            }
        }
    }

    /// The block of `order` at `start`, off every list, made a body: the end it leaves is free.
    unsafe fn body(self, start: u32, order: u32, count: u32, length: f64, owner: i32) {
        let mut end = 1u32 << order;
        let mut piece = order;
        while piece > 0 {
            piece -= 1;
            if end - (1 << piece) >= count {
                end -= 1 << piece;
                self.add_free(piece, start + end);
            }
        }
        set(self.next(start), owner);
        set(self.previous(start), count as i32);
        self.set_mark(start, BODY);
        set(self.given(), get(self.given()).wrapping_add(1));
        self.count(count as i32, length);
    }

    unsafe fn count(self, grains: i32, length: f64) {
        set(
            self.used(),
            get(self.used()).wrapping_add(grains.wrapping_mul(GRAIN as i32)),
        );
        set(self.asked(), (get(self.asked()) as f64 + length) as i32);
    }

    /// The grains to where the next body or free block starts from `at`; 0 where none does.
    unsafe fn step(self, at: u32) -> u32 {
        let mark = self.mark(at);
        let step = if mark == BODY {
            get(self.previous(at))
        } else if mark > 0 && mark & FREE != 0 {
            1i32.wrapping_shl((mark & ORDER) as u32)
        } else {
            0
        };
        if step > 0 && step as u32 <= self.grains() - at {
            step as u32
        } else {
            0
        }
    }
}

impl Lists {
    /// Lists made anew: one free block.
    pub unsafe fn fresh(self) {
        let all = self;
        let top = self.top;
        for word in all.at..all.next(0) {
            set(word, NONE);
        }
        for word in all.given()..all.freed() {
            set(word, 0);
        }
        set(all.freed(), NONE);
        for grain in 0..all.grains() {
            all.set_mark(grain, NONE);
        }
        all.add_free(top, 0);
        set(all.freed(), top as i32);
    }

    /// The lists of `top` copied for a segment of `wider`, the room past the old one's free.
    pub unsafe fn grown(self, into: u32, wider: u32) {
        let from = self;
        let top = self.top;
        let to = Lists {
            at: into,
            top: wider,
        };
        for word in to.at..to.next(0) {
            set(word, NONE);
        }
        copy_words(from.head(0), to.head(0), top + 1);
        copy_words(from.tail(0), to.tail(0), top + 1);
        copy_words(from.next(0), to.next(0), from.grains());
        copy_words(from.previous(0), to.previous(0), from.grains());
        copy_words(from.given(), to.given(), 3);
        set(to.freed(), wider as i32);
        for grain in 0..to.grains() {
            to.set_mark(
                grain,
                if grain < from.grains() {
                    from.mark(grain)
                } else {
                    NONE
                },
            );
        }
        for order in top..wider {
            to.join(order, 1 << order);
        }
    }

    /// Room for `length` bytes ending at `below` at most: its grain, or `NONE`.
    pub unsafe fn place(self, length: f64, below: f64, owner: i32) -> i32 {
        let all = self;
        let top = self.top;
        if !(length > 0.0) || length > all.bytes() || !(below >= length) {
            return NONE;
        }
        let count = grains_in(length);
        let order = order_of(count);
        let last = (below / GRAIN) as i64 - count as i64;
        let mut found = order;
        while found <= top {
            let mut block = get(all.head(found));
            while block >= 0 {
                if block as i64 <= last {
                    let start = block as u32;
                    all.take_free(start);
                    let mut half = found;
                    while half > order {
                        half -= 1;
                        all.add_free(half, start + (1 << half));
                    }
                    all.body(start, order, count, length, owner);
                    return block;
                }
                block = get(all.next(block as u32));
            }
            found += 1;
        }
        NONE
    }

    /// Room for `length` bytes at `offset`, where `place` could have put it: 1 where it was.
    pub unsafe fn place_at(self, offset: f64, length: f64, owner: i32) -> i32 {
        let all = self;
        let top = self.top;
        let start = all.grain_at(offset);
        if !(length > 0.0) || length > all.bytes() || start < 0 {
            return 0;
        }
        let start = start as u32;
        let count = grains_in(length);
        let order = order_of(count);
        if start + (1 << order) > all.grains() || start & ((1 << order) - 1) != 0 {
            return 0;
        }
        let around = all.free_around(start, order);
        if around > top {
            return 0;
        }
        all.split_to(start, around, order);
        all.body(start, order, count, length, owner);
        1
    }

    /// The body at `offset` made `length` bytes long in place: 1 where it was, `NONE` with no body.
    pub unsafe fn grow(self, offset: f64, length: f64, below: f64) -> i32 {
        let all = self;
        let start = all.grain_at(offset);
        if start < 0 || all.mark(start as u32) != BODY {
            return NONE;
        }
        let start = start as u32;
        let count = get(all.previous(start)) as u32;
        if length <= count as f64 * GRAIN {
            return 1;
        }
        if !(length <= all.bytes()) {
            return 0;
        }
        let wanted = grains_in(length);
        if wanted > 1 << order_of(count) || (start + wanted) as f64 * GRAIN > below {
            return 0;
        }
        let mut end = start + count;
        while end < start + wanted {
            let mark = all.mark(end);
            if mark & AWAY != FREE {
                return 0;
            }
            end += 1 << (mark & ORDER);
        }
        let mut from = start + count;
        while from < end {
            let step = 1 << (all.mark(from) & ORDER);
            all.take_free(from);
            from += step;
        }
        set(all.previous(start), wanted as i32);
        all.count((wanted - count) as i32, (wanted - count) as f64 * GRAIN);
        let mut from = start + wanted;
        while from < end {
            let mut piece = 0;
            while from.is_multiple_of(2 << piece) && from + (2 << piece) <= end {
                piece += 1;
            }
            all.join(piece, from);
            from += 1 << piece;
        }
        1
    }

    /// Gives back the body at `offset`, which was asked for with `length` bytes: 0 with no body.
    pub unsafe fn give(self, offset: f64, length: f64) -> i32 {
        let all = self;
        let start = all.grain_at(offset);
        if start < 0 || all.mark(start as u32) != BODY {
            return 0;
        }
        let mut from = start as u32;
        let count = get(all.previous(from)) as u32;
        all.set_mark(from, NONE);
        set(all.given(), get(all.given()).wrapping_sub(1));
        all.count(-(count as i32), -length);
        let end = from + count;
        let mut piece = order_of(count) + 1;
        while piece > 0 {
            piece -= 1;
            if from + (1 << piece) <= end {
                all.join(piece, from);
                from += 1 << piece;
            }
        }
        1
    }

    /// The first body of a span in order, one that runs into it among them: its grain, `NONE` with
    /// none, or where the lists broke. `next_body` goes on from it.
    pub unsafe fn first_in(self, from: u32, span: u32) -> i32 {
        let all = self;
        let top = self.top;
        let mut start = from;
        // Only where a body or a free block starts is a mark: the first at the starts of ever larger
        // blocks around the span is the one that may run into it.
        let mut order = order_of(span) + 1;
        while order <= top {
            let around = from & !((1 << order) - 1);
            let mark = all.mark(around);
            if mark != NONE {
                if mark == BODY {
                    if around + get(all.previous(around)) as u32 > from {
                        return around as i32;
                    }
                } else if mark & FREE != 0 {
                    start = start.max(around + (1 << (mark & ORDER)));
                }
                break;
            }
            order += 1;
        }
        all.next_body(start, from + span)
    }

    /// The first body that starts from grain `from` on and before `to`, `from` where a body or a free
    /// block starts: its grain, `NONE` with none, or where the lists broke.
    pub unsafe fn next_body(self, from: u32, to: u32) -> i32 {
        let all = self;
        let mut grain = from;
        while grain < to {
            if all.mark(grain) == BODY {
                return grain as i32;
            }
            let step = all.step(grain);
            if step == 0 {
                return BROKEN - grain as i32;
            }
            grain += step;
        }
        NONE
    }

    /// `next_body` from the end of the one at `body`, whose length is looked at as any step is.
    pub unsafe fn body_after(self, body: u32, to: u32) -> i32 {
        let step = self.step(body);
        if step == 0 {
            BROKEN - body as i32
        } else {
            self.next_body(body + step, to)
        }
    }

    /// The first body from grain `from` on, which may lie inside a block that was joined since:
    /// for a walk whose bodies are given back as it goes. Its grain, or `NONE`.
    pub unsafe fn body_from(self, from: u32) -> i32 {
        let mut grain = from;
        while grain < self.grains() {
            let mark = self.mark(grain);
            if mark == BODY {
                return grain as i32;
            }
            grain += if mark == NONE { 1 } else { 1 << (mark & ORDER) };
        }
        NONE
    }

    /// Where the last body ends, in grains, or where the lists broke.
    pub unsafe fn end(self) -> i32 {
        let all = self;
        let mut grain = 0;
        let mut end = 0;
        while grain < all.grains() {
            let step = all.step(grain);
            if step == 0 {
                return BROKEN - grain as i32;
            }
            let placed = all.mark(grain) == BODY;
            grain += step;
            if placed {
                end = grain;
            }
        }
        end as i32
    }

    /// Says whose the body at a grain is.
    pub unsafe fn own(self, grain: u32, owner: i32) {
        set(self.next(grain), owner)
    }

    /// Whose the body at a grain is.
    pub unsafe fn owner_of(self, grain: u32) -> i32 {
        get(self.next(grain))
    }

    /// The length a body at a grain was placed with, in grains.
    pub unsafe fn length_of(self, grain: u32) -> i32 {
        get(self.previous(grain))
    }

    /// How many bodies are placed.
    pub unsafe fn bodies(self) -> i32 {
        get(self.given())
    }

    /// The bytes they take.
    pub unsafe fn bytes_used(self) -> i32 {
        get(self.used())
    }

    /// The bytes they were asked for with.
    pub unsafe fn bytes_asked(self) -> i32 {
        get(self.asked())
    }

    /// The largest order freed since `weighed`, `NONE` for none.
    pub unsafe fn freed_most(self) -> i32 {
        get(self.freed())
    }

    pub unsafe fn weighed(self) {
        set(self.freed(), NONE)
    }

    /// The mark at `offset`: -2 where it is no grain of the segment's.
    pub unsafe fn mark_at(self, offset: f64) -> i32 {
        let all = self;
        let grain = all.grain_at(offset);
        if grain < 0 {
            BROKEN
        } else {
            all.mark(grain as u32)
        }
    }

    /// Whether the span at `offset` is free, withdrawn or not.
    pub unsafe fn bare(self, offset: f64, span: u32) -> i32 {
        let all = self;
        let top = self.top;
        let grain = all.grain_at(offset);
        if grain < 0 {
            return 0;
        }
        let mark = all.mark(grain as u32);
        (mark != NONE && mark & AWAY == AWAY
            || all.free_around(grain as u32, order_of(span)) <= top) as i32
    }

    /// A whole free span of `1 << unit` grains that ends at `below` at most taken out of the room, the
    /// last in the smallest free block that has one: its grain, or `NONE`.
    pub unsafe fn withdraw(self, unit: u32, below: f64) -> i32 {
        let all = self;
        let top = self.top;
        let most = (((below / GRAIN) as u32 >> unit) << unit) as i64;
        for order in unit..=top {
            let mut block = get(all.head(order));
            while block >= 0 {
                let start = (block as i64 + (1i64 << order)).min(most) - (1i64 << unit);
                if start >= block as i64 {
                    all.split_to(start as u32, order, unit);
                    all.set_mark(start as u32, AWAY | unit as i32);
                    return start as i32;
                }
                block = get(all.next(block as u32));
            }
        }
        NONE
    }

    /// The free span of `1 << unit` grains at `offset` taken out of the room: 1 where one was.
    pub unsafe fn withdraw_at(self, offset: f64, unit: u32) -> i32 {
        let all = self;
        let top = self.top;
        let start = all.grain_at(offset);
        if start < 0 {
            return 0;
        }
        let start = start as u32;
        let around = all.free_around(start, unit);
        if around > top {
            return 0;
        }
        all.split_to(start, around, unit);
        all.set_mark(start, AWAY | unit as i32);
        1
    }

    /// The span withdrawn at `offset` room again: 0 where none was, `NONE` where it is no grain.
    pub unsafe fn restore(self, offset: f64) -> i32 {
        let all = self;
        let start = all.grain_at(offset);
        if start < 0 {
            return NONE;
        }
        let mark = all.mark(start as u32);
        if mark & AWAY != AWAY || mark == NONE {
            return 0;
        }
        all.set_mark(start as u32, NONE);
        all.join((mark & ORDER) as u32, start as u32);
        1
    }

    /// The first block for `length` bytes from grain `past` on that is all free or withdrawn, some of
    /// it withdrawn in spans of `span` grains: its grain, or `NONE`.
    pub unsafe fn formable(self, length: f64, span: u32, below: f64, past: u32) -> i32 {
        let all = self;
        if !(length <= all.bytes()) {
            return NONE;
        }
        let size = (1u32 << order_of(grains_in(length))).max(span);
        let mut block = past;
        while block + size <= all.grains() && block as f64 * GRAIN + length <= below {
            let mut some = false;
            let mut grain = block;
            while grain < block + size {
                let mark = all.mark(grain);
                if mark == NONE || mark & FREE == 0 {
                    break;
                }
                some |= mark & AWAY == AWAY;
                grain += 1 << (mark & ORDER);
            }
            if some && grain >= block + size {
                return block as i32;
            }
            block += size;
        }
        NONE
    }

    /// The bytes of whole free spans of `1 << unit` grains below `below`.
    pub unsafe fn free_spans(self, unit: u32, below: f64) -> i32 {
        let all = self;
        let top = self.top;
        let most = (((below / GRAIN) as u32 >> unit) << unit) as i64;
        let mut grains = 0;
        for order in unit..=top {
            let mut block = get(all.head(order));
            while block >= 0 {
                grains += ((block as i64 + (1i64 << order)).min(most) - block as i64).max(0);
                block = get(all.next(block as u32));
            }
        }
        grains as i32 * GRAIN as i32
    }

    /// The free block of `order` after `block` in its list, the first after `NONE`.
    pub unsafe fn free_after(self, order: u32, block: i32) -> i32 {
        let all = self;
        get(if block < 0 {
            all.head(order)
        } else {
            all.next(block as u32)
        })
    }

    /// Room for `length` bytes ending at `below` in a free block of less than `1 << unit` grains, none
    /// of those from `except` to `to`: its grain, or `NONE`.
    pub unsafe fn place_in_hole(
        self,
        length: f64,
        unit: u32,
        below: f64,
        except: f64,
        to: f64,
    ) -> i32 {
        let all = self;
        let top = self.top;
        if !(length > 0.0) || length > all.bytes() {
            return NONE;
        }
        let count = grains_in(length);
        let order = order_of(count);
        let last = (below / GRAIN) as i64 - count as i64;
        for hole in order..unit.min(top + 1) {
            let mut block = get(all.head(hole));
            while block >= 0 {
                let offset = block as f64 * GRAIN;
                if block as i64 <= last && (offset < except || offset >= to) {
                    all.split_to(block as u32, hole, order);
                    all.body(block as u32, order, count, length, NONE);
                    return block;
                }
                block = get(all.next(block as u32));
            }
        }
        NONE
    }

    /// The largest body a place ending at `below` would find room for now, in bytes.
    pub unsafe fn largest(self, below: f64) -> f64 {
        let all = self;
        let top = self.top;
        let mut most = 0.0;
        let mut order = top + 1;
        while order > 0 {
            order -= 1;
            let whole = (1u32 << order) as f64 * GRAIN;
            let mut block = get(all.head(order));
            while block >= 0 {
                let start = block as f64 * GRAIN;
                let end = start + whole;
                let room = (if below < end { below } else { end }) - start;
                if room > most {
                    most = room;
                }
                if room == whole {
                    return most;
                }
                block = get(all.next(block as u32));
            }
            if most >= whole {
                return most;
            }
        }
        most
    }
}
