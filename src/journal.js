/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records one thread writes - or many (`writers: n`) - and any number of
 * threads read, the newest kept and the oldest written over: a log, a trace,
 * the times frames were shown, the stores a process made into its code.
 *
 * The writer never waits. A reader that falls behind loses the records the
 * writer laps, and is told so; it cannot hold the writer back. That is what
 * sets this apart from a ring (`ring.js`), whose one reader is handed every
 * record and whose writer waits for it when full.
 *
 * A record is drafted in the writer's own memory: `draft(length)` gives a
 * view of it, the writer fills its first `length` bytes, and `commit()`
 * copies them into the journal and answers the record's sequence. A reader
 * asks for a record by sequence (`read(sequence, take)`) and `take` is handed
 * a copy of the reader's own, made and checked before `take` sees it: only a
 * whole record is ever handed on.
 *
 * Why the check is honest: the writer writes over the bytes of records a
 * reader may be reading that moment, and the reader can tell only by a count
 * the writer moves before it writes a byte, which the reader checks after it
 * read the last one. The bytes themselves go in and come out by plain stores
 * and loads, and those are not held in order by an atomic access alone: a
 * plain store may be seen before a store-release made ahead of it, and a
 * plain load satisfied after a load-acquire made behind it (arm64 does both;
 * V8's `Atomics` are bare stlr and ldar there). What holds them is a
 * sequentially consistent store followed by a sequentially consistent load:
 * those two may not change places, and every engine keeps them in place with
 * something that holds the plain accesses around them too - a locked
 * instruction or mfence on x86; on arm64 a store-release then a load-acquire,
 * which arm64 never reorders and which order what is before the one and after
 * the other, or a dmb. So the writer moves the count and then loads a word
 * before it writes a byte - the count of waits for a record (`SLEEPS`), which
 * it needs anyway - and a reader, its copy made, stores a word of its
 * own and then loads the count. This rests on how engines compile `Atomics`,
 * not on the JavaScript memory model, which orders racing plain accesses by
 * nothing; it costs two atomic accesses a record on each side, where an
 * atomic access a word cost three to four times a record's plain writing.
 *
 * Each record is whole in the buffer (one that would run past the end starts
 * the buffer again), behind a header of its length and sequence, and the
 * index keeps where each of the newest records starts, by the low bits of its
 * sequence.
 *
 * Counts are of bytes ever written and records ever committed, in 32-bit
 * words that wrap, compared by their unsigned difference: exact as long as no
 * reader falls 2^31 records behind. Where the count of bytes wrapped is marked
 * too (`EPOCH`), so an entry of the index that outlived its record's bytes by
 * 4 GiB is not taken for it. The buffer's size is a power of two, so a count of bytes maps to the
 * same place on either side of a wrap; so is the index's length, for the
 * count of records.
 *
 * Many writers (`writers: n`, up to n at once), any thread each, keep a
 * record a slot of fixed room (`slotBytes`), the slots a power of two; record
 * `i` (its sequence less the first) goes in slot `i & (slots - 1)`. Each slot
 * has a stamp: the index of the record in it in the upper 30 bits, and its
 * state - done, a writer at work on it, or said lost for a writer gone at
 * work. The reader's names and answers are the one writer's.
 *
 * Each writer is opened with its thread's identity (`identity.js`), and has
 * a word of its own in the journal's memory at its identity's place: the word
 * says the stamp the writer is at work under, or none. `commit` checks the
 * identity's fence before its claim. Whoever owns a writer that is finished
 * says it gone (`identities.gone(id)`, which runs this journal's `gone`):
 * fenced, waited for a bounded time while it is at work, then repaired.
 *
 * - A writer claims an index by an atomic add on the count of claims, stores
 *   the stamp it will mark under in its word (a plain store), marks its slot
 *   at work by a
 *   compareExchange from the stamp of a record a lap or more before it, done
 *   or said lost, loads the count of waits for a record, writes the length and the bytes by
 *   plain stores, stamps the slot done with its index by an atomic store, and
 *   clears its word by a plain store: four atomics and two plain stores a
 *   record (more only where the compareExchange finds an older record than
 *   the lap before). The words of the table stand 128 bytes apart, a line
 *   each.
 * - A reader loads the count of claims (and the full word once, as the one
 *   writer's reader does): the record must be claimed and not a lap behind,
 *   or it is not there - not yet, or lost (`oldest`). It loads the stamp: not
 *   this record, done, and it is not there either. It copies the length and
 *   the bytes by plain loads, stores a word of its own and loads the stamp
 *   again: the same, and the copy is whole. Four atomics a record.
 *
 * 1. A reader never takes a torn slot. A writer marks the slot at work before
 *    its first byte and stamps it done last, so a slot changes stamp before
 *    its bytes do; a reader that copied any byte of the writer finds the
 *    stamp changed after. Ordering: the writer's compareExchange and load
 *    again, and the reader's store and load of the stamp, are the pairs the
 *    one writer's argument above rests on: the bytes stay after the mark on
 *    the writer's side and before the check on the reader's. The stamp done
 *    is a store-release and its first load by the reader a load-acquire: a
 *    reader that finds a record done finds its bytes.
 *    Neither pair is redundant on arm64. The compareExchange is a load-
 *    acquire and a store-release (ldaxr and stlxr, or casal): the acquire
 *    orders what follows after its read, not after its write, and the
 *    release orders only what came before - so a plain store of a byte may
 *    be seen before the mark is. The load of the count of waits is a load-
 *    acquire after a store-release, which arm64 never reorders: the mark is
 *    seen before any byte after it. On the reader's side a load-acquire
 *    orders only what follows it, so the copy's plain loads may be met after
 *    the check's load; its own store-release, which no load after it may
 *    pass, holds them before. So each pair is load-bearing; whether a given
 *    processor tears without one is another question, and machines answer it
 *    differently (docs/journal.md). The ordering gate races two writers
 *    against readers of the slots the writers lap next, records of several
 *    lines, beside a matched control of that shape with no bracket
 *    (`ordering.cases.fixture.js`): where the control tears, the journal
 *    without its bracket must.
 * 2. Two writers on one slot - index i and i + slots in flight at once, when
 *    the writers outrun the ring - never both write it: only one
 *    compareExchange takes the stamp from a record done (or said lost) before
 *    both. The one that takes it writes; the other drops its own record and
 *    is answered -1 by `commit`. A writer that finds the slot at work drops
 *    its record, whoever is at work: bytes cannot be stopped, so a slot taken
 *    under a writer at work would be handed on torn. One that finds a record
 *    a lap on drops its own: it was that far behind. Writers never wait.
 * 3. A record claimed and not yet stamped is not skipped: `read` answers
 *    undefined and `lost` false, so a reader stops there and asks again. Once
 *    the record a lap on, in the same slot, is claimed, `oldest` passes it:
 *    lost, never finished in time. A writer that ended between its claim and
 *    its stamp is waited for until then, not for ever.
 * 4. A writer that ended at work leaves no slot at work for good. Its word
 *    says the stamp it marked under, stored before the mark (so one that
 *    ended before storing it marked nothing). `gone` takes the slot from that
 *    stamp - at work under it only where the writer marked the slot and did
 *    not stamp it - to the same index said lost, in one compareExchange: a
 *    writer that ended before its mark, or after its stamp (its word not yet
 *    cleared, or its clear not yet seen), left the slot under another stamp,
 *    and nothing is undone. The stamp's index has 30 bits: a `gone` said more
 *    than 2^30 records after the writer ended could find a live writer's
 *    stamp of the same 30 bits, so a host says a writer gone when its thread
 *    ends, not later. A slot said lost is lost to
 *    readers at once (`lost`), and the next lap's writer takes it as from a
 *    record done. `gone` is for a thread that ended only: one still running
 *    would write on into a slot taken again.
 * 5. Lost is said exactly for a record a lap behind the claims - written
 *    over, or never done before the claim that laps it - and for one whose
 *    writer was said gone at work on it. Every sequence a reader passes is
 *    read or said lost.
 *
 * Over a `SharedArrayBuffer` the readers are on other threads; over an
 * `ArrayBuffer` (`shared: false`) they are on the writer's, and nothing else
 * changes.
 */

import { deadlineOf, ownWord, ring, waitUntil, waitUntilAsync, whole } from './bell.js';
import { WrongLayout, alignUp, placeIn } from './bytes.js';
import { isShared, newBuffer } from './memory64.js';

/** Control words. */
const VERSION = 0;
const RECORDS = 1;
const BYTES = 2;
const FIRST = 3;
/** Bytes ever written: moved before the bytes are, so a reader sees a lap. */
const HEAD = 4;
/** Records ever committed: moved after, so a reader that sees a record sees its bytes. */
const WRITTEN = 5;
/**
 * Not zero once `RECORDS` records were committed: the index holds that many
 * from then on, though the count of records wraps back to small numbers.
 */
const FULL = 6;
/**
 * The sequence of the first record that starts since the count of bytes last
 * wrapped at 2^32, and the one of the wrap before (the first sequence until
 * there was one). The index keeps where a record starts by the count's low 32
 * bits, and an entry outlives its bytes when few records are many bytes: past
 * 4 GiB the count comes back round to where a record began, and the distance
 * from it reads small again while a later record lies there. A record that
 * starts before the last wrap is still there only if it starts after the
 * count now, and only if it starts after the wrap before that. Stored before
 * the count of bytes that wrapped, the earlier wrap's first, and loaded after
 * a reader loads the count, this wrap's first: a reader that sees the count
 * past a wrap sees both.
 */
const EPOCH = 7;
const PRIOR = 8;
/**
 * A doorbell a reader waits for records on (`waitFor`), and the count of the
 * waits on it. A writer loads the count as the load of its bracket, after it
 * moved the count of bytes (or marked its slot) and before its first byte - a
 * load it makes anyway, so a commit with no wait costs nothing more - and,
 * its record committed, rings the doorbell where it found a wait counted. A
 * wait counted after that load finds the record begun when it looks (the
 * count of bytes moved, or the slot at work: `inFlight`), and does not sleep
 * past it for long; one counted before is rung.
 */
const RUNG = 11;
const SLEEPS = 12;
const CONTROL_WORDS = 16;
/**
 * How long a wait that found its record begun sleeps before it looks again,
 * in ms: the writer finishes in a fraction of a microsecond, unless its thread
 * was stopped there, and rings nothing for a wait it did not count.
 */
const BEGUN_MS = 1;
const CONTROL_BYTES = CONTROL_WORDS * 4;
/** The word of bytes ever written, for a test that starts a journal near a wrap of it. */
export const HEAD_WORD = HEAD;
/** The marks of the count of bytes' wraps, for tests of the order of accesses. */
export const EPOCH_WORDS = [EPOCH, PRIOR];
/** The word of records ever committed, for a test that starts a journal near a wrap of it. */
export const WRITTEN_WORD = WRITTEN;
/** The count of waits for a record: the load of a writer's bracket, for a test of its order. */
export const SLEEPS_WORD = SLEEPS;

const LAYOUT = 4;
/** The layout of a journal of many writers, a record a slot. */
const SLOTS_LAYOUT = 0x4a4d5702;
/** Records ever claimed by many writers: the sequence the next claim gets. */
const CLAIMED = 9;
/** How many writers the table of many writers holds. */
const WRITERS = 10;
/** A slot's header: its stamp, then the record's length; its bytes after. */
const SLOT_HEADER = 8;

/**
 * A slot's stamp: the record's index (sequence less the first) in its upper 30
 * bits, and its state in the low two: done (0), a writer at work on it
 * (`AT_WORK`), or said lost (`LOST`) for a writer gone at work. Indexes are
 * told apart by their difference over 30 bits, exact while no writer falls a
 * quarter of 2^30 claims behind.
 *
 * @param {number} index
 */
const doneStamp = index=>(index << 2) | 0;
const AT_WORK = 1;
const LOST = 2;
/** The index a stamp is of, over 30 bits. @param {number} stamp */
const indexOf = stamp=>stamp >>> 2;
/** A writer's word: nothing at work (0), or the stamp it is at work under. */
const IDLE = 0;
/**
 * A writer's word stands alone in 128 bytes (an Apple core's line, two of
 * x86's): writers that set and clear theirs every record would otherwise
 * fight over one line.
 */
const WRITER_WORDS = 32;
/** Where writer `writer`'s word lies. @param {number} writer */
const writerAt = writer=>CONTROL_WORDS + writer * WRITER_WORDS;
/**
 * The identity whose place writer `writer` is (`join`ed at its opening), 0 for
 * none, beside its word.
 *
 * @param {number} writer
 */
const ownerAt = writer=>writerAt(writer) + 1;
/** Where the many writers' reader and writer meet the layout's own copy. */
const COPY_OUT = Symbol('copyOut');

/** A record's header: its length, then its sequence; its bytes after. */
const HEADER = 8;
/**
 * The words of a record from which a commit copies its draft as one run
 * (`TypedArray.set`) rather than word by word: a run costs a view made and a
 * call, and pays from about 96 words (a record of 384 bytes) in one thread.
 */
const COPY_RUN = 96;

/** Why a record was not drafted: kept out of `draft` so it stays small enough to inline. @param {number} length @param {number} most */
const refuse = (length, most)=>{
    throw new RangeError(`journal: a record of ${length} bytes, at most ${most}`);
};

/** @param {string} why */
const misuse = why=>{
    throw new Error(`journal: ${why}`);
};

/** @param {number} n @param {number} to */

/** @param {number} n @returns {number} the least power of two not under `n` */
const powerOfTwo = n=>{
    let size = 1;
    while (size < n)
    {
        size *= 2;
    }
    return size;
};

/** A draft or a copy before the first record: no room at all. */
const NONE = new DataView(new ArrayBuffer(0));

/**
 * A view of a buffer of its own for a record of `length` bytes, in place of
 * `view`, whose buffer is detached: a view of it someone kept against the
 * contract fails where it is used, rather than write a record nobody sees or
 * read one that is not there any more.
 *
 * @param {DataView} view @param {number} length
 */
function grown(view, length){
    if (view !== NONE)
    {
        const old = /** @type {any} */ (view.buffer);
        if (typeof old.transfer === 'function')
        {
            old.transfer(0);
        }
        else
        {
            structuredClone(old, { transfer: [old] });
        }
    }
    return new DataView(new ArrayBuffer(Math.max(64, powerOfTwo(length))));
}

/**
 * Where a journal lies: `bytes` at byte `at` of `buffer` - a range of one shared
 * memory, or a buffer of its own (`at` 0, `bytes` the whole), handed over as it is.
 *
 * @typedef {{ buffer: SharedArrayBuffer | ArrayBuffer, at?: number, bytes?: number }}
 *     JournalMemory
 */

/**
 * The memory of a new journal: at byte `at` of `memory` (a range of one shared
 * memory, `journalBytes` long, as every primitive is placed), or in a buffer
 * of its own.
 *
 * @param {Object} [options]
 * @param {number} [options.records]  records a reader can still find by sequence
 *     (4096 by default); with many writers, its slots, rounded up to a power of two
 * @param {number} [options.bytes]  bytes of records, rounded up to a power of two of at
 *     least 64 (1 MiB by default); a record takes its length and 8, rounded up to 8.
 *     One writer only: many writers' records each have a slot (`slotBytes`)
 * @param {'one' | number} [options.writers]  one writer (by default), its records of
 *     any length packed one after another; or up to this many writers at once on any
 *     threads (1 to 4096), each record in a slot of its own (`slotBytes`), each writer
 *     a place in the journal's table of writers (`join`)
 * @param {number} [options.slotBytes]  with many writers: the longest record, the
 *     room each slot keeps, rounded up to 8
 * @param {number} [options.first]  the sequence of the first record (0 by default):
 *     a journal that takes over from another goes on counting where it ended
 * @param {boolean} [options.shared]  over shared memory, for readers on other
 *     threads (by default, where there is a `SharedArrayBuffer`); a journal placed in
 *     a memory is shared
 * @param {WebAssembly.Memory | SharedArrayBuffer} [options.memory]  where it is placed
 * @param {number} [options.at]  its byte there, a multiple of 64
 * @returns {JournalMemory}
 */
export function createJournalMemory({ records = 4096, bytes, writers = 'one', slotBytes,
    first = 0, shared = typeof SharedArrayBuffer === 'function', memory, at } = {})
{
    if (!Number.isInteger(first) || first < 0 || first > 0xffffffff)
    {
        throw new RangeError(`journal: a first sequence of ${first}`);
    }
    const shape = journalShape({ records, bytes, writers, slotBytes });
    let buffer;
    let place = 0;
    if (memory === undefined && !shared)
    {
        buffer = newBuffer(shape.total, false);
    }
    else
    {
        ({ buffer, at: place } = placeIn('journal', { memory, at },
            memory === undefined ? shape.total : alignUp(shape.total, 64)));
    }
    const words = new Int32Array(buffer, place, shape.total / 4);
    words[RECORDS] = shape.records;
    words[BYTES] = shape.room;
    words[FIRST] = first | 0;
    if (shape.writers > 0)
    {
        words[VERSION] = SLOTS_LAYOUT;
        words[WRITERS] = shape.writers;
        // Each slot's stamp says the entry a lap before it finished: the first
        // writer on it finds the stamp it expects.
        const stride = (SLOT_HEADER + shape.room) / 4;
        const table = shape.writers * WRITER_WORDS;
        for (let slot = 0; slot < shape.records; slot++)
        {
            words[CONTROL_WORDS + table + slot * stride] = doneStamp(slot - shape.records);
        }
    }
    else
    {
        words[VERSION] = LAYOUT;
        words[EPOCH] = first | 0;
        words[PRIOR] = first | 0;
    }
    return { buffer, at: place, bytes: shape.total };
}

/**
 * A journal's shape: its records (slots, with many writers), the bytes a
 * record (with many writers) or the records take, its writers (0 for one),
 * and its bytes in all.
 *
 * @param {{ records?: number, bytes?: number, writers?: 'one' | number, slotBytes?: number }}
 *     options
 */
const journalShape = ({ records = 4096, bytes, writers = 'one', slotBytes })=>{
    if (!Number.isInteger(records) || records < 1 || records > 1 << 24)
    {
        throw new RangeError(`journal: ${records} records`);
    }
    if (writers !== 'one' && !(Number.isInteger(writers) && writers >= 1 && writers <= 4096))
    {
        throw new RangeError(`journal: writers ${writers}, not 'one' or 1 to 4096`);
    }
    if (typeof writers === 'number')
    {
        if (bytes !== undefined)
        {
            throw new RangeError('journal: many writers keep a slot a record (slotBytes),'
                + ' not bytes');
        }
        if (typeof slotBytes !== 'number' || !(slotBytes > 0) || slotBytes > 1 << 20)
        {
            throw new RangeError(`journal: slots of ${slotBytes} bytes; at most 1 MiB`);
        }
        const slots = powerOfTwo(records);
        const room = alignUp(slotBytes, 8);
        return { records: slots, room, writers,
            total: CONTROL_BYTES + writers * WRITER_WORDS * 4 + slots * (SLOT_HEADER + room) };
    }
    const size = bytes ?? 1 << 20;
    if (typeof size !== 'number' || !(size > 0) || size > 1 << 30)
    {
        throw new RangeError(`journal: ${size} bytes; at most 1 GiB`);
    }
    if (slotBytes !== undefined)
    {
        throw new RangeError('journal: slotBytes is for many writers');
    }
    const room = Math.max(64, powerOfTwo(size));
    return { records, room, writers: 0,
        total: CONTROL_BYTES + alignUp(powerOfTwo(records) * 4, 8) + room };
};

/**
 * The bytes a journal takes where it is placed (`createJournalMemory`'s
 * `memory` and `at`), its options as `createJournalMemory` takes them.
 *
 * @param {{ records?: number, bytes?: number, writers?: 'one' | number, slotBytes?: number }}
 *     options
 */
export const journalBytes = options=>alignUp(journalShape(options).total, 64);

/**
 * A journal's words, over its range of its buffer.
 *
 * @param {JournalMemory} memory
 */
const wordsOf = ({ buffer, at = 0, bytes = buffer.byteLength - at })=>new Int32Array(buffer, at,
    Math.floor(bytes / 4));

/** The fence of an opening with no identity: one writer's journal, read only or of one thread. */
const noFence = ()=>{};

/**
 * What a reader and a writer of either layout share: a writer's draft in its
 * own memory, a reader's copies of its own (one a depth of reads inside one
 * another's `take`), and the word a reader stores to between its copy and its
 * check. A layout's class says where a record goes (`commit`) and copies one
 * out (`copyOut`, by the symbol, kept off the public surface).
 */
class Sides {
    /** The length of the record drafted and not committed, or -1. */
    #drafted = -1;
    /** The writer's draft, and the same bytes as words to copy. */
    #draft = NONE;
    /** @protected */
    draftWords = new Int32Array(0);
    /**
     * A word of this thread's own (`ownWord`, one a thread) that a reader stores
     * to between its copy and its check; null over memory of one thread, where
     * nothing races and neither side pairs its accesses.
     *
     * @protected @type {Int32Array | null}
     */
    ownWord;
    /** @protected @type {DataView[]} */
    copies = [];
    /** @protected @type {Int32Array[]} */
    copyWords = [];
    /** Reads inside the `take` of another on this opening. */
    #depth = 0;
    /** The journal's words, its doorbell among them (`RUNG`). @protected @type {Int32Array} */
    control = new Int32Array(0);

    /**
     * @param {ArrayBufferLike} buffer @param {number} maxRecord
     * @param {import('./identity.js').Identity | undefined} identity  the writer's thread's,
     *     whose fence `commit` checks first; a reader needs none
     */
    constructor(buffer, maxRecord, identity){
        this.ownWord = typeof SharedArrayBuffer === 'function'
            && isShared(buffer)
            ? ownWord() : null;
        /** The longest record. */
        this.maxRecord = maxRecord;
        /** @protected @type {import('./identity.js').Identity | undefined} */
        this.identity = identity;
        /** @protected Throws `Fenced` where the writer's thread was said gone: one load. */
        this.fence = identity?.check ?? noFence;
        /** @protected The repair this opening gave its identity's table, taken off by `close`. */
        this.unrepair = ()=>{};
    }

    /**
     * This opening ends of its own: its repair taken off its identity's table
     * (a writer of many's), a record drafted and not committed dropped, and a
     * commit after it refused. Its memory may go back to its owner once every
     * opening of it is closed.
     */
    close(){
        this.unrepair();
        this.#drafted = -1;
        this.fence = ()=>{
            throw new Error('journal: this opening is closed');
        };
    }

    /**
     * The writer's: the draft of a record of `length` bytes, a view of the
     * writer's own memory whose first `length` bytes the writer fills before
     * `commit`. Nothing of the journal is touched before the commit. The
     * view stays the draft's until a longer record than any before is
     * drafted; a view kept past that fails where it is used. Throws where
     * `length` is more than `maxRecord`, or where a record drafted is not yet
     * committed.
     *
     * @param {number} length
     * @returns {DataView}
     */
    draft(length){
        if (this.#drafted >= 0)
        {
            misuse('drafted again before a commit');
        }
        // An integer from 0 to the longest, NaN and fractions included:
        // `| 0` leaves only those unchanged.
        if (!(length >= 0 && length <= this.maxRecord && (length | 0) === length))
        {
            refuse(length, this.maxRecord);
        }
        if (length > this.#draft.byteLength)
        {
            this.#draft = grown(this.#draft, length);
            this.draftWords = new Int32Array(this.#draft.buffer);
        }
        this.#drafted = length;
        return this.#draft;
    }

    /**
     * The draft's first `length` bytes into `words` from word `at`, whole
     * words: one by one for a short record, and as one run for a long one,
     * where the run's copy is cheaper than the loop for all the view it makes
     * (`COPY_RUN`).
     *
     * @protected @param {Int32Array} words @param {number} at @param {number} length
     */
    copyDraft(words, at, length){
        const draft = this.draftWords;
        const end = (length + 3) >>> 2;
        if (end >= COPY_RUN)
        {
            words.set(draft.subarray(0, end), at);
            return;
        }
        for (let n = 0; n < end; n++)
        {
            words[at + n] = draft[n];
        }
    }

    /**
     * The length drafted, the draft given up to the commit making it; throws
     * where none is drafted.
     *
     * @protected
     */
    taken(){
        const length = this.#drafted;
        if (length < 0)
        {
            misuse('commit with nothing drafted');
        }
        this.#drafted = -1;
        return length;
    }

    /**
     * The reader's copy at `depth`, grown to hold `length` bytes: its words.
     *
     * @protected @param {number} depth @param {number} length
     */
    copyFor(depth, length){
        const copy = this.copies[depth];
        if (copy === undefined || length > copy.byteLength)
        {
            this.copies[depth] = grown(copy ?? NONE, length);
            this.copyWords[depth] = new Int32Array(this.copies[depth].buffer);
        }
        return this.copyWords[depth];
    }

    /**
     * A reader's: record `sequence` handed to `take` as a copy of this
     * opening's own, whole, as a view and its length, and what `take`
     * returns; or undefined where the record is not there - not written yet,
     * or written over before it was copied (`oldest` says which). `take`
     * keeps nothing of the view: the next read copies over it. A read inside
     * `take` copies into a view of its own.
     *
     * @template T
     * @param {number} sequence
     * @param {(record: DataView, length: number) => T} take
     * @returns {T | undefined}
     */
    read(sequence, take){
        const depth = this.#depth;
        const length = this[COPY_OUT](whole('journal', 'a sequence', sequence, 0, 0xffffffff),
            depth);
        if (length < 0)
        {
            return undefined;
        }
        this.#depth = depth + 1;
        try
        {
            return take(this.copies[depth], length);
        }
        finally
        {
            this.#depth = depth;
        }
    }

    /**
     * Waits, `timeoutMs` at most, until record `sequence` is committed: true
     * where it is - `read` finds it, or it is lost already - false where the
     * time ran out first. A reader that read every record before `sequence`
     * waits so for the next, the doorbell's count taken before it looks, so a
     * record committed between the look and the sleep wakes it. Blocks,
     * serving meanwhile, on a thread that may (`mayWait()`); `waitForAsync` is
     * the same on the event loop, and over memory of one thread's.
     *
     * @param {number} sequence @param {number} timeoutMs
     */
    waitFor(sequence, timeoutMs){
        whole('journal', 'a sequence', sequence, 0, 0xffffffff);
        return this.arrived(sequence) || this.#sleepFor(sequence, deadlineOf(timeoutMs));
    }

    /**
     * `waitFor`'s sleep, record `sequence` not arrived when it looked: a method of its
     * own, as its closures would make `waitFor`'s bindings a context of their own, a
     * cost every wait for a record committed already would pay.
     *
     * @param {number} sequence @param {number} deadline
     */
    #sleepFor(sequence, deadline){
        for (;;)
        {
            // Looked at once counted: committed, or begun by a writer that may
            // have loaded the count before this wait was in it.
            // Begun is asked first: one committed between the two is found by the second, where
            // the other way about neither sees it and nothing rings.
            let begun = false;
            // cold loop: the wait for a record not there, which sleeps
            const ready = ()=>(begun = this.inFlight(sequence)) || this.arrived(sequence);
            if (!waitUntil(this.control, RUNG, SLEEPS, ready, deadline,
                'journal: a wait for a record', '`waitForAsync`'))
            {
                return false;
            }
            if (!begun || this.arrived(sequence)
                // cold loop: as above
                || waitUntil(this.control, RUNG, SLEEPS, ()=>this.arrived(sequence),
                    Math.min(deadline, performance.now() + BEGUN_MS),
                    'journal: a wait for a record', '`waitForAsync`'))
            {
                return true;
            }
            if (performance.now() >= deadline)
            {
                return this.arrived(sequence);
            }
        }
    }

    /**
     * `waitFor` without blocking the thread: a promise of the same answer.
     *
     * @param {number} sequence @param {number} timeoutMs @returns {Promise<boolean>}
     */
    async waitForAsync(sequence, timeoutMs){
        whole('journal', 'a sequence', sequence, 0, 0xffffffff);
        if (this.arrived(sequence))
        {
            return true;
        }
        const deadline = deadlineOf(timeoutMs);
        for (;;)
        {
            // In the order `#sleepFor` says.
            let begun = false;
            // cold loop: the wait for a record not there, which sleeps
            const ready = ()=>(begun = this.inFlight(sequence)) || this.arrived(sequence);
            if (!await waitUntilAsync(this.control, RUNG, SLEEPS, ready, deadline))
            {
                return false;
            }
            if (!begun || this.arrived(sequence)
                // cold loop: as above
                || await waitUntilAsync(this.control, RUNG, SLEEPS, ()=>this.arrived(sequence),
                    Math.min(deadline, performance.now() + BEGUN_MS)))
            {
                return true;
            }
            if (performance.now() >= deadline)
            {
                return this.arrived(sequence);
            }
        }
    }

    /**
     * Whether a writer began record `sequence` and has not committed it: one
     * that loaded the count of waits before a wait counted itself rings
     * nothing, so the wait looks again in `BEGUN_MS`. Each layout's own.
     *
     * @protected @param {number} sequence @returns {boolean}
     */
    inFlight(sequence){
        return misuse(`no record ${sequence}`);
    }

    /**
     * Whether record `sequence` is committed, or lost: a wait for it is over.
     * Each layout's own.
     *
     * @protected @param {number} sequence @returns {boolean}
     */
    arrived(sequence){
        return misuse(`no record ${sequence}`);
    }

    /**
     * Record `sequence` copied into this opening's copy at `depth`: its length,
     * or -1 where it is not there. Each layout's own.
     *
     * @param {number} sequence @param {number} depth @returns {number}
     */
    [COPY_OUT](sequence, depth){
        return misuse(`no record ${sequence} at ${depth}`);
    }
}

/**
 * One side of a journal, opened from its memory in any thread: the writer's
 * methods belong to one thread, the reader's to any. A class: its methods are
 * called on it (`journal.draft(n)`), which is what lets an engine inline
 * them into a caller's hot path.
 */
class OneWriter extends Sides {
    /** The journal's words: control, index and records, all read and written through `Atomics`. */
    #words;
    #firstSequence;
    /** The index's length less one: a mask of the low bits of a sequence. */
    #indexMask;
    /** Where the records begin, in words. */
    #base;
    /** The buffer's size less one: a mask of a count of bytes. */
    #mask;
    /** The writer's own counts; the control words publish them. */
    #head;
    #count;
    #full;
    /** The first sequence that starts since the count of bytes wrapped (`EPOCH`). */
    #epoch;
    /** The count of records `#held` read last. */
    #seen = 0;

    /**
     * @param {JournalMemory} memory
     * @param {import('./identity.js').Identity} [identity]
     */
    constructor(memory, identity){
        const words = wordsOf(memory);
        const buffer = memory.buffer;
        if (words.length < CONTROL_WORDS || words[VERSION] !== LAYOUT)
        {
            throw new WrongLayout('journal');
        }
        // The longest record: one that fits wherever the journal is.
        super(buffer, words[BYTES] - HEADER, identity);
        this.#words = words;
        this.control = words;
        /** Records a reader can still find by sequence. */
        this.records = words[RECORDS];
        /** Bytes of records the journal holds. */
        this.capacity = words[BYTES];
        this.#firstSequence = words[FIRST] >>> 0;
        const indexLength = powerOfTwo(this.records);
        this.#indexMask = indexLength - 1;
        this.#base = alignUp(CONTROL_WORDS + indexLength, 2);
        this.#mask = this.capacity - 1;
        if (!(this.records >= 1) || !(this.capacity >= 64) || (this.capacity & this.#mask) !== 0
            || words.length < this.#base + this.capacity / 4)
        {
            throw new WrongLayout('journal');
        }
        this.#head = Atomics.load(words, HEAD) >>> 0;
        this.#epoch = Atomics.load(words, EPOCH) >>> 0;
        this.#count = Atomics.load(words, WRITTEN) >>> 0;
        this.#full = Atomics.load(words, FULL) !== 0;
    }

    /**
     * The writer's: copies the record drafted into the journal, publishes it,
     * and answers its sequence. Records written before it may be written
     * over now. Throws where none is drafted.
     *
     * @returns {number}
     */
    commit(){
        const length = this.taken();
        this.fence();
        const capacity = this.capacity;
        const need = HEADER + alignUp(length, 8);
        let start = this.#head;
        const at = start & this.#mask;
        if (at + need > capacity)
        {
            // Whole in the buffer: the tail is skipped, and the index says
            // where each record starts, so no reader looks for a marker.
            start = (start + (capacity - at)) >>> 0;
        }
        const sequence = (this.#firstSequence + this.#count) >>> 0;
        const head = (start + need) >>> 0;
        const words = this.#words;
        if (start < this.#head || head < start)
        {
            // The count of bytes wraps: at this record's start where the
            // skipped tail took it past 2^32, else after its end (`EPOCH`).
            Atomics.store(words, PRIOR, this.#epoch | 0);
            this.#epoch = (start < this.#head ? sequence : sequence + 1) >>> 0;
            Atomics.store(words, EPOCH, this.#epoch | 0);
        }
        this.#head = head;
        // Moved before a word is written over: a reader checks its copy
        // against it after, and the check is honest only if it covers them.
        // A load after it, before the first of them: the pair holds the plain
        // stores after it (see above). The count of waits, which the commit
        // rings by (`SLEEPS`).
        Atomics.store(words, HEAD, this.#head | 0);
        let waited = false;
        if (this.ownWord !== null)
        {
            waited = Atomics.load(words, SLEEPS) !== 0;
        }
        const place = this.#base + (start & this.#mask) / 4;
        words[place] = length;
        words[place + 1] = sequence | 0;
        this.copyDraft(words, place + 2, length);
        words[CONTROL_WORDS + (sequence & this.#indexMask)] = start | 0;
        // Stored after every word, by a store-release at least: a reader that
        // loads it and finds the record finds its words.
        this.#count = (this.#count + 1) >>> 0;
        Atomics.store(words, WRITTEN, this.#count | 0);
        // After the count: a reader that finds the word set and reads the
        // count again finds it past `records` too, unless it wrapped.
        if (!this.#full && this.#count >= this.records)
        {
            this.#full = true;
            Atomics.store(words, FULL, 1);
        }
        if (waited)
        {
            ring(words, RUNG, SLEEPS);
        }
        return sequence;
    }

    /** @protected @param {number} sequence */
    arrived(sequence){
        return ((this.written() - sequence) | 0) > 0;
    }

    /**
     * The count of bytes past the end of the records committed: a record
     * begun. The end read from the index and the last record's header, as a
     * reader reads them; a word written over meanwhile reads as one begun,
     * which costs a look again, never a wake lost.
     *
     * @protected @param {number} sequence
     */
    inFlight(sequence){
        const words = this.#words;
        const head = Atomics.load(words, HEAD) >>> 0;
        const count = Atomics.load(words, WRITTEN) >>> 0;
        if (((this.#firstSequence + count - sequence) | 0) > 0)
        {
            return false;
        }
        if (count === 0)
        {
            return head !== 0;
        }
        const start = words[CONTROL_WORDS + ((this.#firstSequence + count - 1)
            & this.#indexMask)] >>> 0;
        const length = words[this.#base + (start & this.#mask) / 4] >>> 0;
        return ((start + HEADER + alignUp(length, 8)) >>> 0) !== head;
    }

    /** The sequence the next record gets: every record before it was committed. */
    written(){
        return (this.#firstSequence + (Atomics.load(this.#words, WRITTEN) >>> 0)) >>> 0;
    }

    /** The sequence of the first record this journal held. */
    first(){
        return this.#firstSequence;
    }

    /**
     * Records ever committed, as the count word says, into `#seen`, and
     * answers how many of the newest the index holds: `records`, or fewer
     * before that many were committed. The count read again where the full
     * word is set though the count read first was short of `records`: the
     * index is full, and either the count wrapped or it passed `records`
     * since, which the second reading sees (the word is set after the count).
     */
    #held(){
        const words = this.#words;
        this.#seen = Atomics.load(words, WRITTEN) >>> 0;
        if (this.#seen >= this.records)
        {
            return this.records;
        }
        if (Atomics.load(words, FULL) === 0)
        {
            return this.#seen;
        }
        this.#seen = Atomics.load(words, WRITTEN) >>> 0;
        return this.records;
    }

    /** The oldest sequence a reader may still find. */
    oldest(){
        const held = this.#held();
        return (this.#firstSequence + this.#seen - held) >>> 0;
    }

    /**
     * Whether record `sequence` is lost to a reader: before `oldest`. The same
     * question as many writers' `lost`, where a record can be lost sooner.
     *
     * @param {number} sequence
     */
    lost(sequence){
        whole('journal', 'a sequence', sequence, 0, 0xffffffff);
        return ((this.oldest() - sequence) | 0) > 0;
    }

    /**
     * Record `sequence` copied into this opening's copy at `depth`: its
     * length, or -1 where it is not there - not committed, another record in
     * its place, or written over before the copy was whole.
     *
     * @param {number} sequence @param {number} depth
     * @returns {number}
     */
    [COPY_OUT](sequence, depth){
        const held = this.#held();
        // Committed, and among the newest the index holds: by the records
        // alone, which stay exact across the count's wrap at 2^32.
        const behind = (this.#firstSequence + this.#seen - sequence) >>> 0;
        if (behind === 0 || behind > held)
        {
            return -1;
        }
        // Plain loads from here to the check: a word the writer wrote over
        // since the count of records was loaded is caught by the check, and
        // the bounds below keep any word read from leading the copy astray.
        const words = this.#words;
        const start = words[CONTROL_WORDS + (sequence & this.#indexMask)] >>> 0;
        const at = start & this.#mask;
        const place = this.#base + at / 4;
        const length = words[place] >>> 0;
        // Another record's header, or words being written: refused before a
        // word is copied, so no copy runs past the room a record could have.
        if ((words[place + 1] >>> 0) !== sequence
            || length > this.capacity - HEADER - at)
        {
            return -1;
        }
        const into = this.copyFor(depth, length);
        for (let n = 0, end = Math.ceil(length / 4); n < end; n++)
        {
            into[n] = words[place + 2 + n];
        }
        // After the last load, behind a store of this opening's own: the
        // pair holds the copy's loads before it (see above). The writer moves
        // this count before it writes over a word, so a copy that took one of
        // them sees it moved.
        if (this.ownWord !== null)
        {
            Atomics.store(this.ownWord, 0, 0);
        }
        const head = Atomics.load(words, HEAD) >>> 0;
        // Unsigned on purpose: within the capacity behind the head is there, and a start
        // read ahead of it reads huge and is refused with the rest - a bounded word.
        if (((head - start) >>> 0) > this.capacity)
        {
            return -1;
        }
        // After the count: a count past a wrap is seen with its marks. A
        // record that starts before the last wrap is there while it starts
        // after the count, if no wrap came between (`EPOCH`).
        if (((sequence - Atomics.load(words, EPOCH)) | 0) < 0
            && (start <= head || ((sequence - Atomics.load(words, PRIOR)) | 0) < 0))
        {
            return -1;
        }
        return length;
    }
}

/**
 * One side of a journal of many writers (`writers: n`): records in slots,
 * one a sequence, any thread writing and any reading. The reader's side and
 * the writer's names are the one writer's (`OneWriter`); see the header for
 * how a record is claimed, marked, written and stamped.
 */
class SlotJournal extends Sides {
    /** @type {Int32Array} */
    #words;
    #firstSequence;
    /** The slots less one: a mask of an index. */
    #mask;
    /** A slot's words: its header and its room. */
    #stride;
    /** Where the slots begin, in words: past the control words and the table of writers. */
    #base;
    /** The count of records `#held` read last. */
    #seen = 0;
    /** This writer's word: its identity's place less one; -1 for a reader with none. */
    #writer = -1;

    /**
     * @param {JournalMemory} memory
     * @param {import('./identity.js').Identity} [identity]  a writer's
     */
    constructor(memory, identity){
        const words = wordsOf(memory);
        const buffer = memory.buffer;
        if (words.length < CONTROL_WORDS || words[VERSION] !== SLOTS_LAYOUT)
        {
            throw new WrongLayout('journal');
        }
        super(buffer, words[BYTES], identity);
        this.#words = words;
        this.control = words;
        /** Records a reader can still find by sequence: the slots. */
        this.records = words[RECORDS];
        /** The bytes a slot keeps: the longest record. */
        this.capacity = words[BYTES];
        this.#firstSequence = words[FIRST] >>> 0;
        this.#mask = this.records - 1;
        this.#stride = (SLOT_HEADER + this.capacity) / 4;
        /** How many writers' words: identities of places 1 to this may write. */
        this.writers = words[WRITERS];
        this.#base = CONTROL_WORDS + this.writers * WRITER_WORDS;
        if (!(this.records >= 1) || (this.records & this.#mask) !== 0 || (this.capacity & 7) !== 0
            || !(this.writers >= 1) || words.length < this.#base + this.records * this.#stride)
        {
            throw new WrongLayout('journal');
        }
        if (identity !== undefined)
        {
            identity.check();
            this.#writer = this.#join(identity);
            this.unrepair = identity.identities.onGone(identity.id, id=>{
                if (this.#placeOf(id) >= 0)
                {
                    this.gone(id);
                }
            }, false, 'a journal');
        }
    }

    /**
     * A place in the journal's own table of writers for `identity`'s thread: one
     * free, or one whose identity was said gone to the end. The table is the
     * journal's, `writers` long, not a word per place of the identities' table.
     * Throws where every place is a live writer's.
     *
     * @param {import('./identity.js').Identity} identity
     */
    #join(identity){
        const words = this.#words;
        for (let writer = 0; writer < this.writers; writer++)
        {
            const owner = Atomics.load(words, ownerAt(writer));
            if ((owner === 0 || owner !== identity.id && identity.identities.freed(owner))
                && Atomics.compareExchange(words, ownerAt(writer), owner, identity.id) === owner)
            {
                Atomics.store(words, writerAt(writer), IDLE);
                return writer;
            }
        }
        throw new RangeError(`journal: all ${this.writers} writers' places are taken`);
    }

    /**
     * The place of `id`'s writer in the table, -1 where it has none: walked, as
     * rare as a thread that ends.
     *
     * @param {number} id
     */
    #placeOf(id){
        for (let writer = 0; writer < this.writers; writer++)
        {
            if (writer !== this.#writer && Atomics.load(this.#words, ownerAt(writer)) === id)
            {
                return writer;
            }
        }
        return -1;
    }

    /**
     * This writer ends of its own: its place in the table given back, then as
     * every opening's close (`Sides.close`).
     */
    close(){
        if (this.#writer >= 0)
        {
            Atomics.compareExchange(this.#words, ownerAt(this.#writer), this.identity?.id ?? 0, 0);
            this.#writer = -1;
        }
        super.close();
    }

    /**
     * The writer's: claims the next sequence, takes its slot, copies the
     * record drafted into it and stamps it done, and answers the sequence; or
     * -1 where the record was dropped, the slot not its own - a writer of the
     * record a lap before is still at work on it, or one a lap on took it
     * first (this writer was that far behind). A dropped record is said lost
     * to readers once the slot's next record is claimed. Never waits. Throws
     * where none is drafted, or this opening has no identity; `Fenced` where its
     * thread was said gone.
     *
     * @returns {number}
     */
    commit(){
        const length = this.taken();
        this.fence();
        const writer = this.#writer;
        if (writer < 0)
        {
            misuse('a writer of many commits with an identity');
        }
        const words = this.#words;
        const index = Atomics.add(words, CLAIMED, 1);
        if (index + 1 === this.records)
        {
            // After the claim: a reader that finds it set and reads the count
            // again finds it past `records` too, unless it wrapped.
            Atomics.store(words, FULL, 1);
        }
        const stamp = this.#base + (index & this.#mask) * this.#stride;
        const mine = doneStamp(index) | AT_WORK;
        // Said before the slot is marked: a writer that ends from here on is
        // found by `gone`, its slot not left at work for ever. A plain store:
        // the compareExchange after it is a release on every processor, and
        // `gone` runs once the thread ended, so it finds the word with the mark.
        words[writerAt(writer)] = mine;
        // The slot taken from the record a lap before, done: in one step, so of
        // two writers a lap apart, one has it. A stamp at work, or of a record
        // a lap on, is not taken: the bytes of a writer at work cannot be
        // stopped, and a slot taken under them would be handed on torn.
        let expected = doneStamp(index - this.records);
        let was = Atomics.compareExchange(words, stamp, expected, mine);
        while (was !== expected)
        {
            const ahead = (index - indexOf(was)) & 0x3fffffff;
            if ((was & AT_WORK) !== 0 || ahead === 0 || ahead >= 0x20000000)
            {
                words[writerAt(writer)] = IDLE;
                return -1;
            }
            // Done or said lost, and older still: the writers between dropped
            // theirs, or a writer gone at work left it said lost.
            expected = was;
            was = Atomics.compareExchange(words, stamp, expected, mine);
        }
        // A load after the mark, before the first byte is written: the pair
        // holds the plain stores after it (see above), so a reader whose copy
        // took one of them finds the stamp at work when it checks. The count
        // of waits, which the commit rings by (`SLEEPS`).
        let waits = false;
        if (this.ownWord !== null)
        {
            waits = Atomics.load(words, SLEEPS) !== 0;
        }
        words[stamp + 1] = length;
        this.copyDraft(words, stamp + 2, length);
        // Last, by a store-release at least: a reader that finds it done finds
        // the words it stamps.
        Atomics.store(words, stamp, doneStamp(index));
        // A plain store: seen late, `gone` finds the slot stamped under another
        // stamp than the one it would undo, and undoes nothing.
        words[writerAt(writer)] = IDLE;
        if (waits)
        {
            ring(words, RUNG, SLEEPS);
        }
        return (this.#firstSequence + index) >>> 0;
    }

    /**
     * Done in its slot, or lost; a record claimed and dropped (its writer was
     * a lap behind, or found the slot at work) is waited for until the next
     * lap's claim says it lost.
     *
     * @protected @param {number} sequence
     */
    arrived(sequence){
        const index = (sequence - this.#firstSequence) >>> 0;
        return (((this.written() - sequence) | 0) > 0 && Atomics.load(this.#words, this.#base
            + (index & this.#mask) * this.#stride) === doneStamp(index)) || this.lost(sequence);
    }

    /**
     * Its slot marked at work by its writer: a record begun.
     *
     * @protected @param {number} sequence
     */
    inFlight(sequence){
        const index = (sequence - this.#firstSequence) >>> 0;
        return Atomics.load(this.#words, this.#base + (index & this.#mask) * this.#stride)
            === (doneStamp(index) | AT_WORK);
    }

    /**
     * Another writer is finished (`id`, its identity's), stopped or not:
     * fenced, waited for a bounded time while it is at work on a slot, then a
     * slot it left at work said lost - its record not handed on, and the next
     * lap's writer takes the slot as from a record done. Whether a slot was
     * said lost. Again, nothing more.
     *
     * @param {number} id
     */
    gone(id){
        const identity = this.identity;
        if (identity === undefined || id === identity.id)
        {
            throw new RangeError(`journal: ${id} is no other writer, or this opening has no`
                + ' identity');
        }
        this.fence();
        const words = this.#words;
        identity.identities.fence(id);
        // No place of its own in the table, or one taken by another since: nothing.
        const writer = this.#placeOf(id);
        if (writer < 0)
        {
            return false;
        }
        identity.identities.left(()=>(Atomics.load(words, writerAt(writer)) & AT_WORK) !== 0, id);
        const was = Atomics.load(words, writerAt(writer));
        let said = false;
        if ((was & AT_WORK) !== 0)
        {
            // At work under `was` only where it marked the slot and did not
            // stamp it: ended before its mark, or after its stamp, the slot
            // holds another stamp and nothing is undone.
            const index = indexOf(was);
            const stamp = this.#base + (index & this.#mask) * this.#stride;
            said = Atomics.compareExchange(words, stamp, was, doneStamp(index) | LOST) === was;
        }
        Atomics.store(words, writerAt(writer), IDLE);
        return said;
    }

    /**
     * The sequence the next claim gets. Records before it were claimed; a
     * reader may find one not yet done, and comes back for it.
     */
    written(){
        return (this.#firstSequence + (Atomics.load(this.#words, CLAIMED) >>> 0)) >>> 0;
    }

    /** The sequence of the first record this journal held. */
    first(){
        return this.#firstSequence;
    }

    /** As the one writer's `#held`, over the records claimed. */
    #held(){
        const words = this.#words;
        this.#seen = Atomics.load(words, CLAIMED) >>> 0;
        if (this.#seen >= this.records)
        {
            return this.records;
        }
        if (Atomics.load(words, FULL) === 0)
        {
            return this.#seen;
        }
        this.#seen = Atomics.load(words, CLAIMED) >>> 0;
        return this.records;
    }

    /**
     * The oldest sequence a reader may still find. A record before it is lost:
     * the record a lap on, in its slot, was claimed - whether the record was
     * written over or never done (its writer dropped it, is that far behind,
     * or ended between its claim and its stamp).
     */
    oldest(){
        const held = this.#held();
        return (this.#firstSequence + this.#seen - held) >>> 0;
    }

    /**
     * Whether record `sequence` is lost to a reader: before `oldest`, or said
     * lost in its slot for a writer gone at work. A record not read and not
     * lost is not done yet: a reader waits for it, never passes it.
     *
     * @param {number} sequence
     */
    lost(sequence){
        whole('journal', 'a sequence', sequence, 0, 0xffffffff);
        const index = (sequence - this.#firstSequence) >>> 0;
        const stamp = this.#base + (index & this.#mask) * this.#stride;
        return Atomics.load(this.#words, stamp) === (doneStamp(index) | LOST)
            || (((this.oldest() - sequence) | 0) > 0);
    }

    /**
     * @param {number} sequence @param {number} depth
     * @returns {number}
     */
    [COPY_OUT](sequence, depth){
        const words = this.#words;
        const index = (sequence - this.#firstSequence) >>> 0;
        // Claimed, and not a lap behind the claims (`oldest`): a stamp alone
        // would take a sequence never claimed for the record a lap before it,
        // or a slot's first stamp for a record before the first.
        const held = this.#held();
        const behind = (this.#seen - index) >>> 0;
        if (behind === 0 || behind > held)
        {
            return -1;
        }
        const stamp = this.#base + (index & this.#mask) * this.#stride;
        const done = doneStamp(index);
        // Done, by a load-acquire at least: the words it stamps are seen after.
        // Not done is not there yet, or not any more: `oldest` tells them apart.
        if (Atomics.load(words, stamp) !== done)
        {
            return -1;
        }
        const length = words[stamp + 1] >>> 0;
        if (length > this.capacity)
        {
            return -1;
        }
        const into = this.copyFor(depth, length);
        for (let n = 0, end = Math.ceil(length / 4); n < end; n++)
        {
            into[n] = words[stamp + 2 + n];
        }
        // After the last load, behind a store of this opening's own: the pair
        // holds the copy's loads before it. A writer marks the slot at work
        // before its first byte, so a copy that took one of them finds the
        // stamp changed.
        if (this.ownWord !== null)
        {
            Atomics.store(this.ownWord, 0, 1);
        }
        return Atomics.load(words, stamp) === done ? length : -1;
    }
}

/**
 * One side of a journal, opened from its memory: of one writer (`OneWriter`) or
 * of many (`writers: n`), the same names on either. A writer of many is opened
 * with its thread's identity (`identity.js`); a reader needs none.
 *
 * @param {JournalMemory} memory
 * @param {{ identity?: import('./identity.js').Identity }} [options]
 * @returns {Journal}
 */
export const openJournal = (memory, { identity } = {})=>(new Int32Array(memory.buffer,
    memory.at ?? 0, 1)[0] === SLOTS_LAYOUT ? new SlotJournal(memory, identity)
    : new OneWriter(memory, identity));

/**
 * One side of a journal: the same names over either layout.
 *
 * @typedef {OneWriter | SlotJournal} Journal
 */

export { OneWriter, SlotJournal };
