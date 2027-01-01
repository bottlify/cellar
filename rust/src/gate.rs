/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What is called from Rust alone, called by the tests: a side of a ring as a module of Rust has
//! it. A record's bytes are `seed`, then one more each.

use super::ring::{Record, Refusal, Ring};
use super::words::{byte, get, set, set_byte};

fn code(refusal: Refusal) -> i32 {
    match refusal {
        Refusal::NotNow => -1,
        Refusal::Closed => -2,
        Refusal::TooLong => -3,
        Refusal::InParts => -4,
    }
}

#[inline(always)]
unsafe fn write(ring: Ring, asked: u32, length: u32, seed: i32) -> i32 {
    let room = match ring.reserve(asked) {
        Ok(room) => room,
        Err(refusal) => return code(refusal),
    };
    for at in 0..length.min(asked) {
        set_byte(ring.data(), room.at + at, seed.wrapping_add(at as i32));
    }
    match ring.commit(room, length) {
        Ok(()) => room.at as i32,
        Err(refusal) => code(refusal),
    }
}

/// Whether the record's bytes go up by one from its first.
#[inline(always)]
unsafe fn whole(ring: Ring, record: Record) -> bool {
    let first = byte(ring.data(), record.at);
    (0..record.length)
        .all(|at| byte(ring.data(), record.at + at) == first.wrapping_add(at as i32) as i8 as i32)
}

/// Words told of the ring at `control`: its first byte's word, its longest record, its bell; 0
/// where there is none.
#[no_mangle]
pub unsafe extern "C" fn gate_ring(control: u32, out: u32) -> i32 {
    match Ring::at(control) {
        None => 0,
        Some(ring) => {
            set(out, ring.data() as i32);
            set(out + 1, ring.most() as i32);
            set(out + 2, ring.bell().0 as i32);
            1
        }
    }
}

/// Room for `asked` bytes taken and `length` of them published: where, or why not.
#[no_mangle]
pub unsafe extern "C" fn gate_write(control: u32, asked: u32, length: u32, seed: i32) -> i32 {
    Ring::at(control).map_or(-9, |ring| write(ring, asked, length, seed))
}

/// The next record looked at, and let go where `lets_go`: its length, or why there is none; where
/// it lies and its first byte in `out`.
#[no_mangle]
pub unsafe extern "C" fn gate_read(control: u32, out: u32, lets_go: i32) -> i32 {
    let Some(ring) = Ring::at(control) else {
        return -9;
    };
    match ring.peek() {
        Err(refusal) => code(refusal),
        Ok(record) => {
            set(out, record.at as i32);
            set(out + 1, byte(ring.data(), record.at));
            let length = if whole(ring, record) {
                record.length as i32
            } else {
                -8
            };
            if lets_go != 0 {
                ring.release(record);
            }
            length
        }
    }
}

/// A writer's thread: `count` records, the n-th of `n * 7 % most` bytes more than four, its number
/// first; asleep where there is no room. How many it slept for, or why it ended.
#[no_mangle]
pub unsafe extern "C" fn gate_writer(control: u32, count: i32, most: u32) -> i32 {
    let Some(ring) = Ring::at(control) else {
        return -9;
    };
    let mut slept = 0;
    for n in 0..count {
        let length = 4 + n as u32 * 7 % most;
        let room = loop {
            let seen = ring.room_count();
            match ring.reserve(length) {
                Ok(room) => break room,
                Err(Refusal::NotNow) => {
                    slept += 1;
                    ring.wait_room(seen, -1);
                }
                Err(refusal) => return code(refusal),
            }
        };
        set(ring.data() + room.at / 4, n);
        for at in 4..length {
            set_byte(ring.data(), room.at + at, n.wrapping_add(at as i32));
        }
        if let Err(refusal) = ring.commit(room, length) {
            return code(refusal);
        }
    }
    slept
}

/// A reader's thread of what `gate_writer` writes, from either side: how many it slept for, or -8
/// at a record that is not the next whole.
#[no_mangle]
pub unsafe extern "C" fn gate_reader(control: u32, count: i32, most: u32) -> i32 {
    let Some(ring) = Ring::at(control) else {
        return -9;
    };
    let mut slept = 0;
    let mut n = 0;
    while n < count {
        let seen = ring.bell().count();
        match ring.peek() {
            Ok(record) => {
                let first = get(ring.data() + record.at / 4);
                let right = record.length == 4 + n as u32 * 7 % most
                    && first == n
                    && (4..record.length).all(|at| {
                        byte(ring.data(), record.at + at) == n.wrapping_add(at as i32) as i8 as i32
                    });
                if !right {
                    return -8;
                }
                ring.release(record);
                n += 1;
            }
            Err(Refusal::NotNow) => {
                slept += 1;
                ring.bell().wait(seen, -1);
            }
            Err(refusal) => return code(refusal),
        }
    }
    slept
}

/// `count` records of `length` bytes written and read on one thread, its bytes left as they are:
/// what a record costs a module that has both sides. Their lengths summed.
#[no_mangle]
pub unsafe extern "C" fn gate_turns(control: u32, count: i32, length: u32) -> i32 {
    let Some(ring) = Ring::at(control) else {
        return -9;
    };
    let mut sum = 0;
    for _ in 0..count {
        if let Ok(room) = ring.reserve(length) {
            let _ = ring.commit(room, length);
        }
        if let Ok(record) = ring.peek() {
            sum += record.length as i32;
            ring.release(record);
        }
    }
    sum
}
