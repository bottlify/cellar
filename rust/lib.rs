// Copyright (c) 2026 Bottlify Project
// Licensed under the Mozilla Public License, version 2.0
// See LICENSE for details

//! Cellar's hot walks over the words of a run's memory. JavaScript stays the reference: each
//! function here answers what its twin there does (`core.js`), over the same words, whose places
//! come from the one table both are built of (`words.rs`, written by `scripts/build-rust.mjs`).
//! Nothing is kept here: no statics and no stack, so an instance a thread is all it takes.

#![no_std]

mod words;

use core::sync::atomic::{AtomicI32, Ordering::SeqCst};
use words::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// The word at byte `at` of the memory, as `Atomics.load` reads it.
fn load(at: u32) -> i32 {
    // SAFETY: a word of the space's head or of a state page, which stay for the space's life.
    unsafe { AtomicI32::from_ptr(at as *mut i32) }.load(SeqCst)
}

/// The first frame of `[frame, end)` that is a source's, clean and not its program's own, or `end`
/// (`toOwn` of `frames.js`). `directory`: the byte of the word that names chunk 0's state page.
#[no_mangle]
pub extern "C" fn to_own(directory: u32, mut frame: u32, end: u32) -> u32 {
    while frame < end {
        let chunk = frame >> CHUNK_SHIFT;
        let last = ((chunk + 1) << CHUNK_SHIFT).min(end);
        let page = load(directory + chunk * 4) as u32;
        if page != 0 {
            let states = page * PAGE_BYTES + F_STATE * 4;
            while frame < last {
                let state = load(states + (frame & (CHUNK_FRAMES - 1)) * FRAME_WORDS * 4);
                if state & (SOURCE | DIRTY | OWN) == SOURCE {
                    return frame;
                }
                frame += 1;
            }
        }
        frame = last;
    }
    end
}
