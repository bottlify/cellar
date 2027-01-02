/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The crate as its tests build it: a ring's sides called as a module of Rust calls them. */

import { KERNEL_32, KERNEL_64 } from './kernel-gate.fixture.js';
import { memoryKind } from './memory64.js';

/**
 * @typedef {Object} Gate  `rust/src/gate.rs`, a ring by its first word
 * @property {(control: number, out: number) => number} gate_ring
 * @property {(control: number, asked: number, length: number, seed: number) => number} gate_write
 * @property {(control: number, out: number, letsGo: number) => number} gate_read
 * @property {(control: number, count: number, most: number) => number} gate_writer
 * @property {(control: number, count: number, most: number) => number} gate_reader
 * @property {(control: number, count: number, length: number) => number} gate_turns
 * @property {(told: number, address: number, length: number, out: number,
 *     letsGo: number) => number} gate_hold
 * @property {(told: number, address: number, turn: number, waits: bigint) => number}
 *     gate_hold_across
 * @property {(told: number, address: number) => number} gate_touch
 * @property {(told: number, enters: number) => number} gate_section
 * @property {(at: number, who: number, count: number) => number} gate_tape_writer
 * @property {(at: number, count: number, ahead: number, stop: number) => number} gate_tape_reader
 * @property {(at: number, place: number, asks: number) => number} gate_tape_place
 * @property {(at: number, who: number, count: number, bytes: number) => number} gate_far_writer
 * @property {(at: number, count: number, bytes: number) => number} gate_far_hand
 * @property {(at: number, count: number, bytes: number, lags: number) => number} gate_far_reader
 * @property {(told: number, count: number, spread: number, asked: number) => number} gate_holder
 * @property {(root: number, name: number, length: number, out: number,
 *     letsGo: number) => number} gate_body
 * @property {(root: number, name: number, names: number, words: number, length: number,
 *     count: number) => number} gate_bodies
 * @property {(root: number, name: number, names: number, words: number, length: number,
 *     count: number) => number} gate_names
 */

/** @param {WebAssembly.Memory} memory @returns {Gate} */
export const gateOver = memory=>/** @type {Gate} */ (/** @type {unknown} */ (
    new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(
        memoryKind(memory) === 'i64' ? KERNEL_64 : KERNEL_32, 'base64')),
    { env: { memory } }).exports));
