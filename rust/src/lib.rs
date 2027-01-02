/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What of Cellar is words in and words out, over the run's memory, which is the memory of the
//! module this is linked into. No statics, no stack of its own there, and no allocation: an
//! instance a thread is all it takes, and a call that ends in a trap leaves nothing but the words
//! it wrote, as one of JavaScript that throws does.

#![no_std]
#![feature(stdarch_wasm_atomic_wait)]
// For the trap alone, whose place in the library is not settled for 64-bit addresses.
#![cfg_attr(all(feature = "module", target_arch = "wasm64"), feature(simd_wasm64))]
// A length that is no number is refused by the comparison it fails.
#![allow(
    clippy::missing_safety_doc,
    clippy::too_many_arguments,
    clippy::neg_cmp_op_on_partial_ord
)]

pub mod bell;
pub mod buddy;
pub mod cache;
pub mod ring;
pub mod space;
pub mod tape;
pub mod words;

#[cfg(feature = "module")]
mod exports;
#[cfg(feature = "gate")]
mod gate;
