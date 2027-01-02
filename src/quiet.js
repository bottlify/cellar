/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * quiet - whether any thread may still hold what it read before a change.
 *
 * A thread that reads a mapping (a frame's delta) and keeps it in a local -
 * generated code does, for as long as a region runs - may write through it
 * after the mapping changed. So whatever the old mapping led to is given back,
 * or written out, only once no thread that may have read it before is still
 * inside the section it read it in. Nothing is added to an access and nobody
 * waits: whoever changes a mapping takes a ticket and keeps it in the shared
 * memory beside what waits on it, and any thread that later finds the ticket
 * passed does the work - not only the one that took it, which may never run
 * again.
 *
 * An era counts the tickets. A thread entering a section reads the era and
 * says it in its word, inside; leaving, it says it is outside. A ticket moves
 * the era on after the change it is for is stored: a thread that entered at
 * the ticket's era or later read the era after the change, and so sees the
 * change in whatever it reads next. A ticket has passed once every thread
 * inside a section entered at its era or later.
 */

import { sharedOnly } from './bell.js';
import { bufferTo, bytesOptions } from './bytes.js';
import { placeOfId } from './identity.js';

/** The era's word, the slots' count, then a word a thread: `era << 1 | inside`, 0 free. */
const H_ERA = 0;
const H_SLOTS = 1;
const HEAD_WORDS = 2;
/** Eras are 30-bit, compared in a window that wraps. */
const ERA_MASK = 0x3fffffff;

/**
 * The bytes the words of `slots` threads take.
 *
 * @param {{ slots: number }} options
 */
export const quietBytes = options=>(HEAD_WORDS
    + bytesOptions('quietBytes', '{ slots }', options).slots) * 4;

/** Whether era `a` comes before era `b`, in a window that wraps. @param {number} a @param {number} b */
const before = (a, b)=>((a - b) & ERA_MASK) > ERA_MASK >>> 1;

/**
 * Opens the words of up to `slots` threads at byte `at` of `memory`
 * (`quietBytes({ slots })`, zero when first opened). Every thread opens it the same
 * way; one that reads mappings and keeps them joins it (`join`).
 *
 * A thread's slot is its identity's place less one (`identity.js`): the
 * slots are as many as the identities' places at least. Every call that
 * changes the words checks the identity's fence first; a thread said gone
 * (`gone`, or the identity's `gone`, which runs this) is waited for, a
 * bounded time, to leave its section, and its slot is parted.
 *
 * Opened with `joins: false`, the opening only takes tickets and asks whether they
 * passed: it has no slot (its thread's place may be past the slots), never enters, and
 * its close parts no slot - what a thread that puts out another's frames opens, beside
 * an opening of its own of the same words it may be inside a section with. It mends nothing by
 * itself as a thread is said gone either: the words may be another's by then, and who opened it
 * knows whether they are, and says `gone`.
 *
 * @param {{ memory: WebAssembly.Memory | ArrayBufferLike, at: number, slots: number,
 *     identity: import('./identity.js').Identity, joins?: boolean }} where
 */
export function openQuiet({ memory, at, slots, identity, joins = true }){
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('quiet: opened with no identity (identity.js\'s join)');
    }
    const buffer = sharedOnly(bufferTo(memory, at + quietBytes({ slots })), 'quiet');
    if (!(Number.isInteger(slots) && slots > 0 && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && at + quietBytes({ slots }) <= buffer.byteLength))
    {
        throw new RangeError(`quiet: ${slots} threads at ${at}`);
    }
    const words = new Int32Array(buffer, at, HEAD_WORDS + slots);
    const said = Atomics.compareExchange(words, H_SLOTS, 0, slots);
    if (said !== 0 && said !== slots)
    {
        throw new RangeError(`quiet: the words at ${at} are of ${said} threads, not ${slots}`);
    }
    // Era 0 is never one a slot says: a slot taken never reads 0.
    Atomics.compareExchange(words, H_ERA, 0, 1);
    let closed = false;
    /** Its fence, then whether this opening was closed: every call's first. */
    const check = ()=>{
        identity.check();
        if (closed)
        {
            throw new Error('quiet: this opening is closed');
        }
    };
    const own = joins ? identity.place - 1 : -1;
    if (own >= slots)
    {
        throw new RangeError(`quiet: ${slots} slots, and an identity of place ${identity.place}`);
    }
    /** @param {number} slot */
    const wordOf = slot=>{
        if (!(Number.isInteger(slot) && slot >= 0 && slot < slots))
        {
            throw new RangeError(`quiet: no thread ${slot}`);
        }
        return HEAD_WORDS + slot;
    };
    /** A slot this thread names must be its own. @param {number} slot */
    const ownWord = slot=>{
        if (own < 0)
        {
            throw new RangeError('quiet: an opening for tickets alone has no slot');
        }
        if (slot !== own)
        {
            throw new RangeError(`quiet: slot ${slot} is not this thread's (${own})`);
        }
        return wordOf(slot);
    };
    const self = {
        /** Where its words lie: the memory it was opened over, their byte and their length. */
        memory,
        at,
        bytes: quietBytes({ slots }),
        /** {@internal} Where this thread's own word lies, a byte of the memory: 0 with none. */
        ownAt: own < 0 ? 0 : at + (HEAD_WORDS + own) * 4,
        /** This thread's slot, taken: its identity's place less one. */
        join(){
            check();
            Atomics.compareExchange(words, ownWord(own), 0, Atomics.load(words, H_ERA) << 1);
            return own;
        },
        /**
         * This opening ends of its own, and never refuses: its slot parted, so no
         * ticket waits on it - a section it is inside left with it, as the thread
         * that closes says it holds nothing it read there any more - and its
         * repair taken off the identity's table. Calls after it throw.
         */
        close(){
            if (closed || !identity.fenced())
            {
                check();
                own >= 0 && Atomics.store(words, wordOf(own), 0);
            }
            unrepair();
            closed = true;
        },
        /**
         * This thread's slot given back, as it ends of its own: it holds nothing
         * from now on. A thread that is finished otherwise is said gone.
         *
         * @param {number} [slot]
         */
        part(slot = own){
            check();
            Atomics.store(words, ownWord(slot), 0);
        },
        /**
         * The thread enters a section in which it may read and keep mappings.
         *
         * @param {number} slot  its own
         */
        enter(slot){
            check();
            const word = ownWord(slot);
            const now = Atomics.load(words, word);
            // In one step from what it read: a repair that parted the slot of a
            // thread fenced after its check is not undone, and the thread is
            // refused as fenced, not told it misused its slot.
            if (now === 0 || (now & 1) !== 0
                || Atomics.compareExchange(words, word, now, (Atomics.load(words, H_ERA) << 1) | 1)
                    !== now)
            {
                identity.check();
                throw new Error(`quiet: thread ${slot} entered twice, or not joined`);
            }
        },
        /**
         * The thread leaves its section: it holds nothing it read in it.
         *
         * @param {number} slot
         */
        leave(slot){
            // Letting go: let through while the slot is still this thread's, even
            // fenced, so a repair waiting for it to leave ends at once.
            identity.holds();
            const word = ownWord(slot);
            const now = Atomics.load(words, word);
            if ((now & 1) === 0)
            {
                // Fenced, and its slot parted by the repair while it was inside:
                // refused as any zombie's call, not a misuse of its own.
                identity.check();
                throw new Error(`quiet: thread ${slot} left a section it was not in`);
            }
            // One step: a repair that parted the slot meanwhile is not undone.
            Atomics.compareExchange(words, word, now, now & ~1);
        },
        /**
         * Whether the thread of this opening is inside a section of these words, whichever
         * opening of them it entered with: a ticket taken now would wait on itself.
         *
         * @internal
         */
        mine: ()=>identity.place <= slots
            && (Atomics.load(words, HEAD_WORDS + identity.place - 1) & 1) !== 0,
        /** Whether `slot` is inside a section now. @internal @param {number} slot */
        inside: slot=>(Atomics.load(words, wordOf(slot)) & 1) !== 0,
        /**
         * A ticket for a change just stored: the era moved on. Kept in the shared
         * memory beside the work that waits on it (never 0).
         */
        ticket(){
            check();
            for (;;)
            {
                const era = Atomics.load(words, H_ERA);
                const next = era >= ERA_MASK ? 1 : era + 1;
                if (Atomics.compareExchange(words, H_ERA, era, next) === era)
                {
                    return next;
                }
            }
        },
        /**
         * The threads that hold ticket `ticket` back: each inside a section it entered
         * before the ticket, and how many eras before. A ticket that never passes
         * names here the thread it waits on - one that ended inside its section and
         * was never parted.
         *
         * @param {number} ticket @returns {{ slot: number, behind: number }[]}
         */
        holders(ticket){
            /** @type {{ slot: number, behind: number }[]} */
            const held = [];
            for (let slot = 0; slot < slots; slot++)
            {
                const word = Atomics.load(words, HEAD_WORDS + slot);
                if ((word & 1) !== 0 && before(word >>> 1, ticket))
                {
                    held.push({ slot, behind: (ticket - (word >>> 1)) & ERA_MASK });
                }
            }
            return held;
        },
        /**
         * Of two tickets, the older: in a window that wraps.
         *
         * @internal
         * @param {number} a @param {number} b
         */
        older: (a, b)=>(before(a, b) ? a : b),
        /**
         * The era of the thread inside a section that entered first, -1 with none inside: a ticket
         * has passed where it is no later than this. So while it stays, no ticket that waited goes
         * by, nor one taken since: whoever looked at them all need not look again.
         *
         * @internal
         */
        oldestInside(){
            let least = -1;
            for (let slot = 0; slot < slots; slot++)
            {
                const word = Atomics.load(words, HEAD_WORDS + slot);
                if ((word & 1) !== 0 && (least < 0 || before(word >>> 1, least)))
                {
                    least = word >>> 1;
                }
            }
            return least;
        },
        /**
         * Whether ticket `ticket` has passed: every thread inside a section now
         * entered at its era or later. Any thread asks it.
         *
         * @param {number} ticket @param {number} [but]  a slot not asked after
         */
        passed(ticket, but = -1){
            for (let slot = 0; slot < slots; slot++)
            {
                const word = Atomics.load(words, HEAD_WORDS + slot);
                if (slot !== but && (word & 1) !== 0 && before(word >>> 1, ticket))
                {
                    return false;
                }
            }
            return true;
        },
        /**
         * Every slot parted: said by a thread that knows every other of these words has ended.
         * `gone` leaves a slot whose place another thread was given since; none of theirs is
         * joined here.
         *
         * @internal
         */
        partAll(){
            check();
            for (let slot = 0; slot < slots; slot++)
            {
                slot !== own && Atomics.store(words, wordOf(slot), 0);
            }
        },
        /**
         * Another thread is finished (`id`, its identity's), stopped or not:
         * fenced, waited for a bounded time to leave its section, then its slot
         * parted, so the tickets it held back pass. Again, nothing more.
         *
         * @param {number} id
         */
        gone(id){
            check();
            const slot = placeOfId(id) - 1;
            if (!joins && slot >= slots)
            {
                // A thread of the run that these words have no slot for.
                return;
            }
            const word = wordOf(slot);
            if (slot === own)
            {
                throw new RangeError(`quiet: ${id} is this thread's own`);
            }
            identity.identities.fence(id);
            // A place joined again since is another thread's slot: left as it is.
            if (identity.identities.taken(id))
            {
                return;
            }
            identity.identities.left(()=>(Atomics.load(words, word) & 1) !== 0, id);
            Atomics.store(words, word, 0);
        },
    };
    const unrepair = !joins ? ()=>{} : identity.identities.onGone(identity.id, id=>{
        if (placeOfId(id) - 1 !== own && placeOfId(id) <= slots)
        {
            self.gone(id);
        }
    }, false, 'a quiet');
    return self;
}

/** @typedef {ReturnType<typeof openQuiet>} Quiet */
