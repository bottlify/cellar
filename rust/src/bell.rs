/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A doorbell (`bell.js`): a count that is moved and rung, and how many sleep on it. One word for
//! all: the same ring wakes a thread asleep in wasm, in `Atomics.wait` and on its event loop.

use super::words::{add, compare_exchange, load, notify, sleep, Woken};

/// A doorbell's words past its count.
const SLEEPS: u32 = 1;
const SLEEPS_ON: u32 = 2;
const MARK: u32 = 3;
const DOORBELL: i32 = 0x4245_4c4c;
const IN_TURN: i32 = -1;
const RUNG: i32 = -2;
const WAKE_TRIES: u32 = 200;

/// A doorbell by the word of its count.
#[derive(Clone, Copy)]
pub struct Bell(pub u32);

impl Bell {
    /// The count: taken before one looks for what it rings for.
    pub unsafe fn count(self) -> i32 {
        load(self.0)
    }

    /// Moves the count on and wakes what sleeps on it.
    pub unsafe fn ring(self) {
        let Bell(bell) = self;
        add(bell, 1);
        if load(bell + SLEEPS) == 0 {
            return;
        }
        notify(bell);
        if load(bell + MARK) != DOORBELL {
            return;
        }
        // Its thread asleep for something else: woken there, as `wakeAsleep` of `bell.js` says.
        for _ in 0..WAKE_TRIES {
            let at = load(bell + SLEEPS_ON);
            if at == 0
                || at == RUNG
                || at == IN_TURN && compare_exchange(bell + SLEEPS_ON, IN_TURN, RUNG) == IN_TURN
                || at != IN_TURN && notify(at as u32 - 1) > 0
            {
                return;
            }
        }
    }

    /// Sleeps till the count is past `seen`, at most `nanoseconds`, for ever below zero. In slices
    /// where the thread serves others while it waits. Not on a page's own thread: a trap.
    pub unsafe fn wait(self, seen: i32, nanoseconds: i64) -> Woken {
        sleep_counted(self.0, self.0 + SLEEPS, seen, nanoseconds)
    }
}

/// Sleeps on word `at`, counted among those asleep in word `sleeps`. Counted before the word is
/// compared: who moves it after that sees the count, or this sees it moved.
pub unsafe fn sleep_counted(at: u32, sleeps: u32, seen: i32, nanoseconds: i64) -> Woken {
    add(sleeps, 1);
    let woken = sleep(at, seen, nanoseconds);
    add(sleeps, -1);
    woken
}
