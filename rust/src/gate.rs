/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What is called from Rust alone, called by the tests: a side of a ring as a module of Rust has
//! it. A record's bytes are `seed`, then one more each.

use super::cache::Index;
use super::ring::{Record, Refusal, Ring};
use super::space::{self, Space};
use super::tape::{self, Tape};
use super::words::{byte, compare_exchange, get, load, set, set_byte, store};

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

fn why(refusal: space::Refusal) -> i32 {
    match refusal {
        space::Refusal::NotHere => 0,
        space::Refusal::Busy => -1,
        space::Refusal::Fenced => -2,
        space::Refusal::Moved => -3,
    }
}

/// The bytes at `address` held, told at `out` - the page, the offset in it - and let go of where
/// `lets_go`: how many.
#[no_mangle]
pub unsafe extern "C" fn gate_hold(
    told: u32,
    address: f64,
    length: u32,
    out: u32,
    lets_go: i32,
) -> i32 {
    let space = Space::at(told);
    match space.hold(address, length) {
        Err(refusal) => why(refusal),
        Ok(held) => {
            set(out, held.page as i32);
            set(out + 1, held.offset as i32);
            if lets_go != 0 {
                if let Err(refusal) = space.release(held) {
                    return why(refusal);
                }
            }
            held.bytes as i32
        }
    }
}

/// A section entered where `enters`, else left: 1, or why not.
#[no_mangle]
pub unsafe extern "C" fn gate_section(told: u32, enters: i32) -> i32 {
    let space = Space::at(told);
    match if enters != 0 {
        space.enter()
    } else {
        space.leave()
    } {
        Ok(()) => 1,
        Err(refusal) => why(refusal),
    }
}

/// The trimmed frame of `address` said used: 1, or why not.
#[no_mangle]
pub unsafe extern "C" fn gate_touch(told: u32, address: f64) -> i32 {
    match Space::at(told).touch(address) {
        Err(refusal) => why(refusal),
        Ok(()) => 1,
    }
}

/// The byte at `address` held, `turn` said 1 and waited on till JavaScript moves it on, and let go
/// of: what `release` said.
#[no_mangle]
pub unsafe extern "C" fn gate_hold_across(told: u32, address: f64, turn: u32, waits: i64) -> i32 {
    let space = Space::at(told);
    match space.hold(address, 1) {
        Err(refusal) => why(refusal),
        Ok(held) => {
            set(turn, 1);
            super::words::notify(turn);
            super::words::sleep(turn, 1, waits);
            match space.release(held) {
                Err(refusal) => why(refusal),
                Ok(()) => 1,
            }
        }
    }
}

/// A thread that holds `count` ranges of `spread` frames, each frame's first word its number, and
/// looks at every frame it got: how many it held, or -8 at one that is another's.
#[no_mangle]
pub unsafe extern "C" fn gate_holder(told: u32, count: i32, spread: u32, asked: u32) -> i32 {
    let space = Space::at(told);
    let mut held_ever = 0;
    let mut random = 1u32;
    for _ in 0..count {
        random = random.wrapping_mul(1664525).wrapping_add(1013904223);
        let frame = (random >> 8) % spread;
        let address = frame as f64 * 65536.0;
        if let Ok(held) = space.hold(address, asked * 65536) {
            for look in 0..4 * held.bytes / 65536 {
                let k = look % (held.bytes / 65536);
                if get(held.word() + k * 16384) != (frame + k) as i32 {
                    return -8;
                }
            }
            held_ever += 1;
            loop {
                match space.release(held) {
                    Ok(()) => break,
                    Err(space::Refusal::Busy) => {}
                    Err(_) => return -7,
                }
            }
        }
    }
    held_ever
}

/// The name of `length` units from word `name` on found and its body held, told at `out` - its
/// grain, its length, its record - and let go of where `lets_go`: its first byte, or below zero
/// why there is none.
#[no_mangle]
pub unsafe extern "C" fn gate_body(
    root: u32,
    name: u32,
    length: u32,
    out: u32,
    lets_go: i32,
) -> i32 {
    let Some(index) = Index::at(root) else {
        return -9;
    };
    let Some(found) = index.find(name, length) else {
        return -1;
    };
    match index.enter(found) {
        Err(refusal) => -1 - refusal as i32,
        Ok(body) => {
            set(out, body.grain as i32);
            set(out + 1, body.length as i32);
            set(out + 2, found.id as i32);
            let first = byte(body.word(), 0) & 0xff;
            if lets_go != 0 {
                index.leave(body);
            }
            first
        }
    }
}

/// A thread that reads `count` of `names` names of `length` units, one after another from word
/// `name` on, `words` apart: each body's every byte is its name's number. How many it read, or -8
/// at another's byte.
#[no_mangle]
pub unsafe extern "C" fn gate_bodies(
    root: u32,
    name: u32,
    names: u32,
    words: u32,
    length: u32,
    count: i32,
) -> i32 {
    let index = Index::known(root);
    let mut read = 0;
    for n in 0..count as u32 {
        let which = n * 7 % names;
        if let Some(found) = index.find(name + which * words, length) {
            if let Ok(body) = index.enter(found) {
                let right = (0..body.length).all(|at| byte(body.word(), at) & 0xff == which as i32);
                index.leave(body);
                if !right {
                    return -8;
                }
                read += 1;
            }
        }
    }
    read
}

/// A thread that looks up `count` names as `gate_bodies` has them, each always there: how many, or
/// -7 at one not found, which the table or the names as they move would hide.
#[no_mangle]
pub unsafe extern "C" fn gate_names(
    root: u32,
    name: u32,
    names: u32,
    words: u32,
    length: u32,
    count: i32,
) -> i32 {
    let index = Index::known(root);
    for n in 0..count as u32 {
        if index.find(name + n % names * words, length).is_none() {
            return -7;
        }
    }
    count
}

/// The tape of the tests: its head's word, its reader's four, the bytes and the slack in two more,
/// then how many records were read, and the records.
unsafe fn tape(at: u32) -> Tape {
    Tape {
        data: at + 16,
        bytes: get(at + 5) as u32,
        head: at,
        marks: at + 1,
        slack: get(at + 6) as u32,
    }
}

/// A word of record `n` of writer `who`.
fn spoken(who: u32, n: u32, at: u32) -> i32 {
    ((who << 24 ^ n.wrapping_mul(0x9e37_79b1)).wrapping_add(at * 31) | 1) as i32
}

/// A writer's thread: `count` records of 2 to 40 words, each over zeros alone. After each it takes
/// the place it is at, and finds its record read once the reader is past that. How often it slept,
/// or below zero what was wrong: -1 no zeros there, -2 past the place and its record not read.
#[no_mangle]
pub unsafe extern "C" fn gate_tape_writer(at: u32, who: u32, count: u32) -> i32 {
    let tape = tape(at);
    let mut slept = 0;
    for n in 0..count {
        let words = 2 + spoken(who, n, 7) as u32 % 39;
        let first = loop {
            if let Some(first) = tape.take(words * 4) {
                break first;
            }
            // Full: as a program's call does then, it waits for all there is.
            slept += !tape.wait(tape.now(), 1_000_000) as i32;
        };
        for k in 0..words {
            if load(first + k) != 0 {
                return -1;
            }
        }
        store(first, (who << 24 | n) as i32);
        for k in 2..words {
            set(first + k, spoken(who, n, k));
        }
        let after = tape.after((first - tape.data + words) * 4);
        tape.whole(first, words * 4);
        // Past its own record alone, and past all there are by now.
        let now = tape.now();
        if (tape.passed(after) || tape.passed(now)) && load(at + 8 + who) as u32 <= n {
            return -2;
        }
        if n % 64 == 0 {
            let place = if n % 128 == 0 { after } else { now };
            while !tape.wait(place, 1_000_000) {
                slept += 1;
            }
            if load(at + 8 + who) as u32 <= n {
                return -2;
            }
        }
    }
    slept
}

/// The reader's thread, from where the one before it was: till `count` were read in all, `ahead` of
/// them before it says so. How many it read, or below zero: -1 broken, -2 a word is another's, -3 a
/// writer's are not in order. `stop` not 0: it ends in the middle once that many were read.
#[no_mangle]
pub unsafe extern "C" fn gate_tape_reader(at: u32, count: u32, ahead: u32, stop: u32) -> i32 {
    let tape = tape(at);
    let mut from = tape.read();
    let mut read = 0;
    let mut unsaid = 0;
    while (load(at + 7) as u32) < count {
        match tape.next(from) {
            Err(tape::Refusal::Broken) => return -1,
            Err(tape::Refusal::NotNow) => {
                from = tape.done(from);
                unsaid = 0;
                continue;
            }
            Ok(record) => {
                let said = get(record.word) as u32;
                let (who, n) = (said >> 24, said & 0xff_ffff);
                for k in 2..record.words {
                    if get(record.word + k) != spoken(who, n, k) {
                        return -2;
                    }
                }
                if load(at + 8 + who) as u32 != n {
                    return -3;
                }
                if stop != 0 && read >= stop && unsaid == 0 {
                    return read as i32;
                }
                store(at + 8 + who, n as i32 + 1);
                store(at + 7, load(at + 7) + 1);
                read += 1;
                unsaid += 1;
                from = record.end;
                if unsaid > ahead {
                    from = tape.done(from);
                    unsaid = 0;
                }
            }
        }
    }
    tape.done(from);
    read as i32
}

/// The place now where `asks` is 0, else whether the reader is past `place`.
#[no_mangle]
pub unsafe extern "C" fn gate_tape_place(at: u32, place: u32, asks: i32) -> u32 {
    if asks != 0 {
        tape(at).passed(place) as u32
    } else {
        tape(at).now()
    }
}

/// A tape read far behind: as `tape`, but that its fifth word is the writers' limit and its bytes
/// are told. Words 12 and 13: the runs handed on, and read; the last 32 of them after the bytes.
unsafe fn far_tape(at: u32, bytes: u32) -> Tape {
    Tape { bytes, ..tape(at) }
}

/// A writer there: `gate_tape_writer`'s records, each only as far as the limit says. Below zero
/// what was wrong: -1 no zeros there, -2 past its record's place and it was not read.
#[no_mangle]
pub unsafe extern "C" fn gate_far_writer(at: u32, who: u32, count: u32, bytes: u32) -> i32 {
    let tape = far_tape(at, bytes);
    let mut slept = 0;
    for n in 0..count {
        let words = 2 + spoken(who, n, 7) as u32 % 39;
        let first = loop {
            let seen = tape.seen();
            // One at a time, and the head before the limit, as `Tape::turn` asks.
            while compare_exchange(at + 14, 0, 1) != 0 {
                core::hint::spin_loop();
            }
            let head = load(at);
            let fits = head as u32 + words * 4 <= load(at + 5) as u32;
            let mine = fits && compare_exchange(at, head, head + words as i32 * 4) == head;
            store(at + 14, 0);
            if mine {
                break tape.data + head as u32 / 4;
            }
            if !fits {
                slept += !tape.moved(seen, 1_000_000) as i32;
            }
        };
        for k in 0..words {
            if load(first + k) != 0 {
                return -1;
            }
        }
        store(first, (who << 24 | n) as i32);
        for k in 2..words {
            set(first + k, spoken(who, n, k));
        }
        let after = tape.after((first - tape.data + words) * 4);
        tape.whole(first, words * 4);
        if tape.passed(after) && load(at + 8 + who) as u32 <= n {
            return -2;
        }
    }
    slept
}

/// Who hands the runs on, till `count` records were. How often the longest had no room after one.
#[no_mangle]
pub unsafe extern "C" fn gate_far_hand(at: u32, count: u32, bytes: u32) -> i32 {
    let tape = far_tape(at, bytes);
    let queue = at + 16 + bytes / 4;
    let (mut from, mut records, mut stood) = (0, 0, 0);
    while records < count {
        let (end, broken) = tape.whole_from(from);
        if broken {
            return -1;
        }
        if end != from {
            let handed = load(at + 12) as u32;
            while handed.wrapping_sub(load(at + 13) as u32) >= 32 {
                core::hint::spin_loop();
            }
            let mut next = from;
            while let Ok(record) = tape.next(next) {
                if record.end > end {
                    break;
                }
                records += 1;
                next = record.end;
            }
            set(queue + handed % 32 * 2, from as i32);
            set(queue + handed % 32 * 2 + 1, end as i32);
            store(at + 12, handed as i32 + 1);
        }
        loop {
            let seen = tape.seen();
            let (on, room) = tape.turn(at + 5, end);
            from = on;
            // One who took room before the end is not handed on yet: no start over till it is.
            if room || load(tape.head) as u32 != on {
                break;
            }
            stood += 1;
            tape.moved(seen, 1_000_000);
        }
    }
    stood
}

/// The far reader, `lags` looks slower at each run. -2 a word is another's, -3 out of order.
#[no_mangle]
pub unsafe extern "C" fn gate_far_reader(at: u32, count: u32, bytes: u32, lags: u32) -> i32 {
    let tape = far_tape(at, bytes);
    let queue = at + 16 + bytes / 4;
    let mut read = 0;
    while read < count {
        let taken = load(at + 13) as u32;
        if load(at + 12) as u32 == taken {
            core::hint::spin_loop();
            continue;
        }
        let from = get(queue + taken % 32 * 2) as u32;
        let end = get(queue + taken % 32 * 2 + 1) as u32;
        for _ in 0..lags {
            load(at + 12);
        }
        let mut next = from;
        while next < end {
            let word = tape.data + next / 4;
            let said = get(word) as u32;
            let (who, n) = (said >> 24, said & 0xff_ffff);
            let words = get(word + 1) as u32 / 4;
            for k in 2..words {
                if get(word + k) != spoken(who, n, k) {
                    return -2;
                }
            }
            if words < 2 || load(at + 8 + who) as u32 != n {
                return -3;
            }
            store(at + 8 + who, n as i32 + 1);
            read += 1;
            next += words * 4;
        }
        tape.read_through(from, end);
        store(at + 13, taken as i32 + 1);
    }
    read as i32
}
