/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The threads of the ordering gate (`ordering.cases.fixture.js`): a writer
 * and a reader of the journal itself, and a writer and a reader of the two
 * shapes beside it that say what the machine does - plain words with no
 * atomic at all, and a sequence check with no bracket; and a writer and a
 * reader of the frame table's 8-byte entries, with the writer's shape with no
 * FRAME_CHECK beside it; and the writers and the reader of a ring of many
 * writers (`words-guest.fixture.js`); and the stamps' markers and taker
 * (`stamps-race.fixture.js`); and a space's end (`space-ends-race.fixture.js`). The same file is a
 * node worker (its role in `workerData`) and a browser's module worker (its
 * role in the first message).
 */

import { openJournal } from './journal.js';
import { openIdentities } from './identity.js';
import { openBorrower, openLender } from './lending.js';
import { openRing } from './ring.js';
import { FRAME_BYTES, FRAME_SEAM, mapFrame, placeOf } from './frame-table.js';
import { WIDE_FRAMES, WIDE_NULL, widePlace } from './ordering.cases.fixture.js';
import { reading, writing } from './words-guest.fixture.js';
import { marking, taking } from './stamps-race.fixture.js';
import { ending, lookingOn } from './space-ends-race.fixture.js';

/**
 * A wasm reader of the wide table as generated code reads it: `entry(frame)` is
 * one aligned `i64.load` of frame `frame`'s entry from the memory's first byte.
 */
const WIDE_READER = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // the magic, version 1
    0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7e, // types: (i32) -> i64
    0x02, 0x0b, 0x01, 0x01, 0x6d, 0x03, 0x6d, 0x65, 0x6d, // imports: "m" "mem"
    0x02, 0x03, 0x01, 0x01, // a memory, shared with a maximum, 1 page and at most 1
    0x03, 0x02, 0x01, 0x00, // functions: one of type 0
    0x07, 0x09, 0x01, 0x05, 0x65, 0x6e, 0x74, 0x72, 0x79, 0x00, 0x00, // exports: "entry"
    0x0a, 0x0c, 0x01, 0x0a, 0x00, // code: one body of 10 bytes, no locals
    0x20, 0x00, 0x41, 0x03, 0x74, // local.get 0, i32.const 3, i32.shl
    0x29, 0x03, 0x00, 0x0b, // i64.load align 8 offset 0, end
]);

/**
 * One wide writer's remaps for as long as it races: every frame to its other
 * place by `store(frame, place)`.
 *
 * @param {(frame: number, place: number) => void} store @param {() => boolean} stopped
 */
const remapping = (store, stopped)=>{
    let written = 0;
    for (let which = 1; !stopped(); which ^= 1)
    {
        for (let frame = 0; frame < WIDE_FRAMES; frame++)
        {
            store(frame, widePlace(frame, which));
            written++;
        }
    }
    return { written };
};

/**
 * A wide reader: every frame's place read in JS (`placeOf`) and by the wasm
 * reader's `i64.load`, each one of the frame's two places or the slow
 * path; any other is torn.
 *
 * @param {WebAssembly.Memory} memory @param {() => boolean} stopped
 */
const wideReading = (memory, stopped)=>{
    const table = new BigInt64Array(memory.buffer, 0, WIDE_FRAMES);
    const { entry } = /** @type {{ entry: (frame: number) => bigint }} */ (
        /** @type {unknown} */ (new WebAssembly.Instance(new WebAssembly.Module(WIDE_READER),
            { m: { mem: memory } }).exports));
    let read = 0;
    let torn = 0;
    while (!stopped())
    {
        for (let frame = 0; frame < WIDE_FRAMES; frame++)
        {
            const first = widePlace(frame, 0);
            const second = widePlace(frame, 1);
            const js = placeOf(table, frame * FRAME_BYTES);
            const whole = entry(frame);
            const wasm = (whole & 1n) !== 0n ? -1 : frame * FRAME_BYTES + Number(whole & ~3n);
            for (const place of [js, wasm])
            {
                read += place === -1 ? 0 : 1;
                torn += place === -1 || place === first || place === second ? 0 : 1;
            }
        }
    }
    return { read, torn };
};

/** Words a record or block holds; each one says the write it is of. */
const WORDS = 16;
/** Where the shapes keep their sequence and their words: lines apart, 128 bytes an Apple core's. */
const SEQ = 0;
const DATA = 128;

/**
 * Each role over its memory until `stopped()`; `stop()` ends the race for every
 * thread of it.
 *
 * @type {Record<string, (memory: any, stopped: () => boolean, id: number | undefined,
 *     stop: () => void) => Record<string, number>>}
 */
const roles = {
    wideWriter(memory, stopped){
        const table = new BigInt64Array(memory.buffer, 0, WIDE_FRAMES);
        return remapping((frame, place)=>mapFrame(table, WIDE_NULL, frame, place), stopped);
    },
    wideReader: wideReading,
    // The matched control: the high half, then the low, no FRAME_CHECK between.
    wideBareWriter(memory, stopped){
        const halves = new Int32Array(memory.buffer, 0, WIDE_FRAMES * 2);
        return remapping((frame, place)=>{
            const delta = place - frame * FRAME_BYTES;
            Atomics.store(halves, frame * 2 + 1, Math.floor(delta / 2 ** 32));
            Atomics.store(halves, frame * 2, delta % 2 ** 32 + FRAME_SEAM);
        }, stopped);
    },
    wideBareReader: wideReading,
    journalWriter(memory, stopped){
        const journal = openJournal(memory);
        let written = 0;
        while (!stopped())
        {
            for (let k = 0; k < 4096; k++)
            {
                const sequence = journal.written();
                const view = journal.draft(WORDS * 4);
                for (let i = 0; i < WORDS; i++)
                {
                    view.setUint32(i * 4, sequence, true);
                }
                journal.commit();
                written++;
            }
        }
        return { written };
    },
    journalReader(memory, stopped){
        const journal = openJournal(memory);
        let read = 0;
        let torn = 0;
        let next = journal.oldest();
        const take = (/** @type {DataView} */ view, /** @type {number} */ length)=>{
            if (length !== WORDS * 4)
            {
                return false;
            }
            for (let i = 0; i < WORDS; i++)
            {
                if (view.getUint32(i * 4, true) !== next)
                {
                    return false;
                }
            }
            return true;
        };
        while (!stopped())
        {
            if (next === journal.written())
            {
                continue;
            }
            const oldest = journal.oldest();
            if (((oldest - next) | 0) > 0)
            {
                next = oldest;
            }
            const whole = journal.read(next, take);
            if (whole !== undefined)
            {
                read++;
                torn += whole ? 0 : 1;
            }
            next = (next + 1) >>> 0;
        }
        return { read, torn };
    },
    // Many writers: every word of a record says its writer and its count.
    slotsWriter({ journal: memory, ids, words }, stopped, id = 0){
        const journal = /** @type {import('./journal.js').SlotJournal} */ (openJournal(memory,
            { identity: openIdentities(ids).join() }));
        let written = 0;
        while (!stopped())
        {
            for (let k = 0; k < 4096; k++)
            {
                const tag = (id << 24) | (written & 0xffffff);
                const view = journal.draft(words * 4);
                for (let i = 0; i < words; i++)
                {
                    view.setUint32(i * 4, tag, true);
                }
                journal.commit();
                written++;
            }
        }
        return { written };
    },
    slotsReader({ journal: memory, words }, stopped){
        const journal = openJournal(memory);
        let read = 0;
        let torn = 0;
        const take = (/** @type {DataView} */ view, /** @type {number} */ length)=>{
            const tag = view.getUint32(0, true);
            let mixed = length !== words * 4;
            for (let i = 1; i < words && !mixed; i++)
            {
                mixed = view.getUint32(i * 4, true) !== tag;
            }
            return mixed;
        };
        let missed = 0;
        while (!stopped())
        {
            // The slots the writers lap next, read again and again: the claims
            // after `oldest` take its slot and the one after it, so a copy of
            // them races the next writers' bytes. The newest, once a round,
            // keeps a record just stamped in the race as well.
            for (let k = 0; k < 9; k++)
            {
                const sequence = k < 8 ? journal.oldest() + (k & 1) : journal.written() - 1;
                const mixed = journal.read(sequence >>> 0, take);
                if (mixed === undefined)
                {
                    missed++;
                    continue;
                }
                read++;
                torn += mixed ? 1 : 0;
            }
        }
        return { read, torn, missed };
    },
    // A lending: each lend's words say its count; the lender claims it at once
    // (stashing it where the borrower has not begun) and writes the next over it.
    lendingWriter({ lending, ring, from, ids }, stopped){
        const lender = openLender(lending, {}, { identity: openIdentities(ids).join() });
        const out = openRing(ring);
        const words = ()=>new Int32Array(lending.memory.buffer, from, WORDS);
        const note = new Int32Array(2);
        let written = 0;
        while (!stopped())
        {
            for (let k = 0; k < 256; k++)
            {
                lender.claim(from, WORDS * 4);
                words().fill(written);
                const slot = lender.lend(from, WORDS * 4);
                if (slot < 0)
                {
                    continue;
                }
                note[0] = slot;
                note[1] = written++;
                if (!out.writeWaiting(new Uint8Array(note.buffer), 10_000))
                {
                    throw new Error('ordering: the borrower read no note in 10 s');
                }
            }
        }
        out.close();
        return { written };
    },
    lendingReader({ lending, ring, ids }, stopped){
        const borrower = openBorrower(lending, {}, { identity: openIdentities(ids).join() });
        const into = openRing(ring);
        let read = 0;
        let torn = 0;
        let tag = 0;
        /** @param {Uint8Array} bytes @param {number} offset @param {number} length */
        const use = (bytes, offset, length)=>{
            const words = new Int32Array(bytes.buffer, offset, length / 4);
            let mixed = false;
            for (let i = 0; i < words.length; i++)
            {
                mixed ||= words[i] !== tag;
            }
            torn += mixed ? 1 : 0;
        };
        const take = (/** @type {Uint8Array} */ record)=>{
            const note = new Int32Array(record.buffer, record.byteOffset, 2);
            tag = note[1];
            read += borrower.borrow(note[0], use) ? 1 : 0;
        };
        while (!stopped() || !into.closed())
        {
            into.drain(take, 64);
        }
        into.drain(take);
        return { read, torn };
    },
    plainWriter(memory, stopped){
        const w = new Int32Array(memory);
        let k = 0;
        while (!stopped())
        {
            for (let round = 0; round < 4096; round++)
            {
                k++;
                for (let i = 0; i < WORDS; i++)
                {
                    w[DATA + i] = k;
                }
                w[SEQ] = k;
            }
        }
        return { written: k };
    },
    plainReader(memory, stopped){
        const w = new Int32Array(memory);
        let read = 0;
        let torn = 0;
        while (!stopped())
        {
            for (let round = 0; round < 4096; round++)
            {
                // Words written before the flag, read after it: a word older
                // than the flag is a load the processor or compiler moved.
                const flag = w[SEQ];
                let older = false;
                for (let i = 0; i < WORDS; i++)
                {
                    older ||= w[DATA + i] < flag;
                }
                read++;
                torn += older ? 1 : 0;
            }
        }
        return { read, torn };
    },
    // Many writers' slots with no bracket at all: the journal's claim, mark,
    // bytes and stamp, the same slots, copy length and lapping reads. The
    // matched control of the journal of many writers' mutants.
    bareSlotsWriter({ memory, words }, stopped){
        const w = new Int32Array(memory);
        const stride = 2 + words;
        let written = 0;
        while (!stopped())
        {
            for (let round = 0; round < 4096; round++)
            {
                const index = Atomics.add(w, SEQ, 1);
                const slot = DATA + (index & 7) * stride;
                const stamp = Atomics.load(w, slot);
                if ((stamp & 3) !== 0 || Atomics.compareExchange(w, slot, stamp, (index << 2) | 1)
                    !== stamp)
                {
                    continue;
                }
                for (let i = 0; i < words; i++)
                {
                    w[slot + 2 + i] = index;
                }
                Atomics.store(w, slot, index << 2);
                written++;
            }
        }
        return { written };
    },
    bareSlotsReader({ memory, words }, stopped){
        const w = new Int32Array(memory);
        const stride = 2 + words;
        const copy = new Int32Array(words);
        let read = 0;
        let torn = 0;
        let missed = 0;
        while (!stopped())
        {
            for (let k = 0; k < 4096; k++)
            {
                const index = (Atomics.load(w, SEQ) - 8 + (k & 1)) | 0;
                const slot = DATA + (index & 7) * stride;
                if (index < 0 || Atomics.load(w, slot) !== index << 2)
                {
                    missed++;
                    continue;
                }
                for (let i = 0; i < words; i++)
                {
                    copy[i] = w[slot + 2 + i];
                }
                if (Atomics.load(w, slot) !== index << 2)
                {
                    missed++;
                    continue;
                }
                read++;
                let mixed = false;
                for (let i = 0; i < words; i++)
                {
                    mixed ||= copy[i] !== index;
                }
                torn += mixed ? 1 : 0;
            }
        }
        return { read, torn, missed };
    },
    bareWriter(memory, stopped){
        const w = new Int32Array(memory);
        let k = 0;
        while (!stopped())
        {
            for (let round = 0; round < 4096; round++)
            {
                k++;
                Atomics.store(w, SEQ, 2 * k - 1);
                for (let i = 0; i < WORDS; i++)
                {
                    w[DATA + i] = k;
                }
                Atomics.store(w, SEQ, 2 * k);
            }
        }
        return { written: k };
    },
    bareReader(memory, stopped){
        const w = new Int32Array(memory);
        const copy = new Int32Array(WORDS);
        let read = 0;
        let torn = 0;
        while (!stopped())
        {
            for (let round = 0; round < 4096; round++)
            {
                const before = Atomics.load(w, SEQ);
                if ((before & 1) !== 0)
                {
                    continue;
                }
                for (let i = 0; i < WORDS; i++)
                {
                    copy[i] = w[DATA + i];
                }
                if (Atomics.load(w, SEQ) !== before)
                {
                    continue;
                }
                read++;
                let mixed = false;
                for (let i = 0; i < WORDS; i++)
                {
                    mixed ||= copy[i] !== before / 2;
                }
                torn += mixed ? 1 : 0;
            }
        }
        return { read, torn };
    },
    // The stamps' markers and taker, over stamps or the bare shape; the taker ends the race
    // at the first mark lost.
    /** @param {any} memory @param {() => boolean} stopped @param {number} id */
    stampsWriter: (memory, stopped, id = 0)=>marking(memory, 0x9e3779b9 + id, stopped),
    /**
     * @param {any} memory @param {() => boolean} stopped @param {number | undefined} _
     * @param {() => void} stop
     */
    stampsReader: (memory, stopped, _, stop)=>taking(memory, stopped, stop),
    /** @param {any} memory @param {() => boolean} stopped @param {number} id */
    stampsBareWriter: (memory, stopped, id = 0)=>marking(memory, 0x9e3779b9 + id, stopped),
    /**
     * @param {any} memory @param {() => boolean} stopped @param {number | undefined} _
     * @param {() => void} stop
     */
    stampsBareReader: (memory, stopped, _, stop)=>taking(memory, stopped, stop),
    // A space's end and those short of pages, their looks said or, bare, not.
    /** @param {any} memory @param {() => boolean} stopped */
    endsWriter: (memory, stopped)=>ending(memory, stopped),
    /** @param {any} memory @param {() => boolean} stopped @param {number} id */
    endsReader: (memory, stopped, id = 0)=>lookingOn(memory, stopped, id, false),
    /** @param {any} memory @param {() => boolean} stopped */
    endsBareWriter: (memory, stopped)=>ending(memory, stopped),
    /** @param {any} memory @param {() => boolean} stopped @param {number} id */
    endsBareReader: (memory, stopped, id = 0)=>lookingOn(memory, stopped, id, true),
    // The ring of many writers: writer 0 in JS, the others the guest's sequence in wasm.
    /** @param {any} memory @param {() => boolean} stopped @param {number} id */
    manyRingWriter: (memory, stopped, id = 0)=>({ written: writing({ ...memory, id,
        guest: id !== 0 }, stopped).written }),
    // At the first record wrong it ends the race: what follows says nothing.
    /**
     * @param {any} memory @param {() => boolean} stopped @param {number | undefined} _
     * @param {() => void} stop
     */
    manyRingReader(memory, stopped, _, stop){
        const { read, torn, disordered, fronts, laps } = reading(memory.ring, { writers: 3,
            timeoutMs: 0 }, stopped);
        stop();
        return { read, torn: torn + disordered, fronts, laps };
    },
};

/** @param {{ role: string, memory: unknown, control: SharedArrayBuffer, id?: number }} data */
const run = ({ role, memory, control, id })=>{
    const stop = new Int32Array(control);
    return roles[role](memory, ()=>Atomics.load(stop, 0) !== 0, id, ()=>{
        Atomics.store(stop, 0, 1);
    });
};

if (typeof process === 'object' && process.versions?.node)
{
    const { parentPort, workerData } = await import('node:worker_threads');
    parentPort?.postMessage(run(workerData));
}
else
{
    self.onmessage = ({ data })=>postMessage(run(data));
}
