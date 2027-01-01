/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The run's memory as 32-bit words told by number, which reach 16 GiB whatever an address is.

use core::ptr::{copy_nonoverlapping, read, write};

fn word(at: u32) -> *mut i32 {
    (at as usize * 4) as *mut i32
}

fn place(at: u32, offset: u32) -> *mut i8 {
    (at as usize * 4 + offset as usize) as *mut i8
}

pub unsafe fn get(at: u32) -> i32 {
    read(word(at))
}

pub unsafe fn set(at: u32, value: i32) {
    write(word(at), value)
}

/// The signed byte `offset` bytes past word `at`.
pub unsafe fn byte(at: u32, offset: u32) -> i32 {
    read(place(at, offset)) as i32
}

pub unsafe fn set_byte(at: u32, offset: u32, value: i32) {
    write(place(at, offset), value as i8)
}

pub unsafe fn copy_words(from: u32, to: u32, count: u32) {
    copy_nonoverlapping(word(from), word(to), count as usize)
}
