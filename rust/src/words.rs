/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The run's memory as 32-bit words told by number, which reach 16 GiB whatever an address is.

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy, copy_nonoverlapping, read, write, write_bytes};
use core::sync::atomic::{AtomicI32, Ordering::SeqCst};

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

/// The UTF-16 unit `offset` units past word `at`.
pub unsafe fn unit(at: u32, offset: u32) -> u32 {
    read((at as usize * 4 + offset as usize * 2) as *const u16) as u32
}

pub unsafe fn copy_words(from: u32, to: u32, count: u32) {
    copy_nonoverlapping(word(from), word(to), count as usize)
}

/// `count` words and `past` bytes more, past bytes `to_past` and `from_past` of their words, moved
/// as `copyWithin` does where the two overlap.
pub unsafe fn move_bytes(to: u32, to_past: u32, from: u32, from_past: u32, count: u32, past: u32) {
    let length = count as usize * 4 + past as usize;
    copy(place(from, from_past), place(to, to_past), length)
}

/// As many bytes from there on made zeros.
pub unsafe fn zero_bytes(at: u32, at_past: u32, count: u32, past: u32) {
    write_bytes(place(at, at_past), 0, count as usize * 4 + past as usize)
}

fn shared<'a>(at: u32) -> &'a AtomicI32 {
    unsafe { AtomicI32::from_ptr(word(at)) }
}

/// `Atomics.load`, and below it the others, as JavaScript has them over the same words.
pub unsafe fn load(at: u32) -> i32 {
    shared(at).load(SeqCst)
}

pub unsafe fn store(at: u32, value: i32) {
    shared(at).store(value, SeqCst)
}

/// What the word was.
pub unsafe fn add(at: u32, value: i32) -> i32 {
    shared(at).fetch_add(value, SeqCst)
}

/// What the word was.
pub unsafe fn or(at: u32, bits: i32) -> i32 {
    shared(at).fetch_or(bits, SeqCst)
}

/// What the word was.
pub unsafe fn and(at: u32, bits: i32) -> i32 {
    shared(at).fetch_and(bits, SeqCst)
}

/// What the word was.
pub unsafe fn compare_exchange(at: u32, seen: i32, value: i32) -> i32 {
    match shared(at).compare_exchange(seen, value, SeqCst, SeqCst) {
        Ok(was) | Err(was) => was,
    }
}

/// Whether the memory holds `count` words from word `at` on, as long as it is now.
pub fn reaches(at: u32, count: u32) -> bool {
    at as u64 + count as u64 <= wasm::memory_size::<0>() as u64 * 16384
}

/// Between two looks at a word another thread is about to change.
pub fn pause() {
    core::hint::spin_loop()
}

/// Wakes every wait on the word, in wasm or in JavaScript, asleep or on an event loop: how many.
pub unsafe fn notify(at: u32) -> u32 {
    wasm::memory_atomic_notify(word(at), u32::MAX)
}

/// How a sleep ended.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Woken {
    Rung,
    /// The word was another value already.
    Moved,
    TimedOut,
}

/// Sleeps while the word is `seen`, at most `nanoseconds`, for ever below zero. A trap on a thread
/// that may not sleep: a page's own.
pub unsafe fn sleep(at: u32, seen: i32, nanoseconds: i64) -> Woken {
    match wasm::memory_atomic_wait32(word(at), seen, nanoseconds) {
        0 => Woken::Rung,
        1 => Woken::Moved,
        _ => Woken::TimedOut,
    }
}
