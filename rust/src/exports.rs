/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The crate as a module of its own: what JavaScript calls by name.

use super::buddy::Lists;
use super::cache::{Found, Index};
use super::space::Space;
use super::tape::Tape;
use super::words;
#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

macro_rules! buddy {
    ($($name:ident = $method:ident($($argument:ident: $kind:ty),*) $(-> $answer:ty)?;)*) => {$(
        #[no_mangle]
        pub unsafe extern "C" fn $name(at: u32, top: u32, $($argument: $kind),*) $(-> $answer)? {
            Lists { at, top }.$method($($argument),*)
        }
    )*};
}

buddy! {
    buddy_fresh = fresh();
    buddy_grown = grown(into: u32, wider: u32);
    buddy_place = place(length: f64, below: f64, owner: i32) -> i32;
    buddy_place_at = place_at(offset: f64, length: f64, owner: i32) -> i32;
    buddy_grow = grow(offset: f64, length: f64, below: f64) -> i32;
    buddy_give = give(offset: f64, length: f64) -> i32;
    buddy_first_in = first_in(from: u32, span: u32) -> i32;
    buddy_body_after = body_after(body: u32, to: u32) -> i32;
    buddy_body_from = body_from(from: u32) -> i32;
    buddy_end = end() -> i32;
    buddy_mark = mark_at(offset: f64) -> i32;
    buddy_bare = bare(offset: f64, span: u32) -> i32;
    buddy_withdraw = withdraw(unit: u32, below: f64) -> i32;
    buddy_withdraw_at = withdraw_at(offset: f64, unit: u32) -> i32;
    buddy_restore = restore(offset: f64) -> i32;
    buddy_formable = formable(length: f64, span: u32, below: f64, past: u32) -> i32;
    buddy_free_spans = free_spans(unit: u32, below: f64) -> i32;
    buddy_free_after = free_after(order: u32, block: i32) -> i32;
    buddy_place_in_hole = place_in_hole(length: f64, unit: u32, below: f64, except: f64, to: f64) -> i32;
    buddy_largest = largest(below: f64) -> f64;
    buddy_own = own(grain: u32, owner: i32);
    buddy_owner_of = owner_of(grain: u32) -> i32;
    buddy_length_of = length_of(grain: u32) -> i32;
    buddy_bodies = bodies() -> i32;
    buddy_used = bytes_used() -> i32;
    buddy_asked = bytes_asked() -> i32;
    buddy_freed = freed_most() -> i32;
    buddy_weighed = weighed();
}

/// A body entered (`Index::enter`), of the index whose root begins at word `root`: 0 where it was,
/// else why not, by the numbers `reader.js` has for it.
#[no_mangle]
pub unsafe extern "C" fn cache_enter(
    root: u32,
    id: u32,
    name_at: i32,
    name_length: u32,
    epoch: i32,
) -> i32 {
    let found = Found {
        id,
        name_at,
        name_length,
        epoch,
    };
    match Index::known(root).enter(found) {
        Ok(_) => 0,
        Err(refusal) => refusal as i32,
    }
}

#[no_mangle]
pub unsafe extern "C" fn cache_leave(root: u32, id: u32) {
    Index::known(root).leave_record(id)
}

/// Bytes of the memory moved (`copyWithinRun`), the places and the length by their words, and in
/// `past` the bytes past those: two bits for where to, where from and the length, in that order. A
/// place told in bytes is a number past the small ones, which JavaScript may make on its heap.
#[no_mangle]
pub unsafe extern "C" fn memory_copy(to: u32, from: u32, count: u32, past: u32) {
    words::move_bytes(to, past & 3, from, past >> 2 & 3, count, past >> 4 & 3)
}

/// Bytes of the memory made zeros (`zero`): two bits of `past` for where, and two for the length.
#[no_mangle]
pub unsafe extern "C" fn memory_zero(at: u32, count: u32, past: u32) {
    words::zero_bytes(at, past & 3, count, past >> 2 & 3)
}

/// A space's frames held (`Frames.pin`) and let go of, told of at word `told`: 1, or 0 where they
/// are JavaScript's to hold or let go of, nothing changed.
#[no_mangle]
pub unsafe extern "C" fn space_pin(told: u32, first: u32, count: u32) -> i32 {
    Space::at(told).pin_all(first, count).is_ok() as i32
}

#[no_mangle]
pub unsafe extern "C" fn space_unpin(told: u32, first: u32, count: u32, epoch: i32) -> i32 {
    Space::at(told).unpin_all(first, count, epoch).is_ok() as i32
}

/// A program's records (`tape.js`), the numbers of their first word, of the head's and of the
/// reader's first. Where the whole ones from byte `from` on end, and 1 more where what follows them is
/// broken.
#[no_mangle]
pub unsafe extern "C" fn tape_whole(data: u32, bytes: u32, head: u32, from: u32) -> u32 {
    let (end, broken) = Tape {
        data,
        bytes,
        head,
        marks: 0,
        slack: 0,
    }
    .whole_from(from);
    end | broken as u32
}

#[no_mangle]
pub unsafe extern "C" fn tape_done(
    data: u32,
    bytes: u32,
    head: u32,
    marks: u32,
    slack: u32,
    to: u32,
) -> u32 {
    Tape {
        data,
        bytes,
        head,
        marks,
        slack,
    }
    .done(to)
}

#[no_mangle]
pub unsafe extern "C" fn tape_now(head: u32, marks: u32) -> u32 {
    Tape {
        data: 0,
        bytes: 0,
        head,
        marks,
        slack: 0,
    }
    .now()
}

#[no_mangle]
pub unsafe extern "C" fn tape_passed(bytes: u32, marks: u32, place: u32) -> i32 {
    Tape {
        data: 0,
        bytes,
        head: 0,
        marks,
        slack: 0,
    }
    .passed(place) as i32
}

/// Where who hands runs on goes on from, and 1 more where the longest record has no room there.
#[no_mangle]
pub unsafe extern "C" fn tape_turn(
    data: u32,
    bytes: u32,
    head: u32,
    marks: u32,
    slack: u32,
    limit: u32,
    to: u32,
) -> u32 {
    let (at, room) = Tape {
        data,
        bytes,
        head,
        marks,
        slack,
    }
    .turn(limit, to);
    at | !room as u32
}

#[no_mangle]
pub unsafe extern "C" fn tape_read_through(data: u32, marks: u32, from: u32, to: u32) {
    Tape {
        data,
        bytes: 0,
        head: 0,
        marks,
        slack: 0,
    }
    .read_through(from, to)
}
