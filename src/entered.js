/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * entered - the records a reader's thread holds past a call, in the cache's
 * memory, so that a thread that ends holding them is taken out by another.
 *
 * A reader counts itself into a record's state word while it reads the body.
 * The count names no thread: a thread terminated inside would keep the body
 * hot and its room held for the run. A synchronous `with` is inside for the
 * microseconds of its callback, and the hottest read path pays nothing for
 * it: that risk is bounded as `gone`'s is. A read held until its promise
 * settles, and a `keep`, last as long as their owner wants - a GDI+ object's
 * life - so a reader opened with an identity writes each into an entry of its
 * own, one word in the range the keeper made for its identity's place
 * (`openKeeper({ readers })`), and lets the entry go as it leaves. When the
 * thread is said gone, any thread's reader takes its entries out of their
 * records (`identities.gone`): a record a dead thread held goes on as if it
 * had left.
 *
 * An entry is the record it names, the state of the entry, and the low bits of
 * its thread's generation: a thread that joins the place again never writes an
 * entry an earlier thread's could be taken for, so a zombie's late leave finds
 * its entry gone and is refused, never counted twice. Every reader of the
 * identity claims entries of the place in their word's one step, and each keeps
 * one ready (held, record bits 0) to write its next hold into.
 *
 *     generation (9 bits) | state (2 bits) | record + 1 (21 bits)
 *
 * The entry is written before the record is entered (`ENTERING`) and said
 * held after; it is said leaving before the record is left and freed after.
 * A thread can end between any two of those: one that ended `HELD` is taken
 * out of its record; one that ended `ENTERING` or `LEAVING` may or may not
 * have counted itself in the record, which nothing can tell. The repair waits
 * a bounded time for it (`Identities.left`), then leaves such a record as it
 * is - a body kept for the run, never a count taken twice - and counts it
 * (`entriesUndecided`). A worker terminated stops at a call or a loop's
 * turn: the only one it can stop at inside these steps is the call into the
 * record's enter, before it, so an entry it leaves undecided held nothing; a
 * record left counted takes a thread starved past the bound, or one stopped
 * between two of its stores (the death probe).
 */

import { placeOfId } from './identity.js';
import { H_ENTRIES, H_ENTRY_PLACES, H_ENTRY_SLOTS, RETIRED_LAST, R_STATE, wordAt }
    from './shared.js';

/** An entry's states, above the record's bits; 0 is a free entry. */
const HELD = 1;
const ENTERING = 2;
const LEAVING = 3;
const STATE_SHIFT = 21;
const RECORD_MASK = (1 << STATE_SHIFT) - 1;
const GENERATION_SHIFT = 23;
const GENERATION_MASK = 0x1ff;
/** An entry a dead thread left undecided: out of use for the run. */
const UNDECIDED = -1;
/** The range's head: entries left undecided, and those taken out by a repair. */
const E_UNDECIDED = 0;
const E_TAKEN_OUT = 1;
const HEAD_WORDS = 16;

/**
 * The bytes the readers' entries of `places` identities' places, `slots`
 * entries a place, take: a reader is inside `slots` records at most at once.
 *
 * @param {number} places @param {number} slots
 */
export const enteredBytes = (places, slots)=>{
    if (!(Number.isInteger(places) && places >= 1 && places <= 4095))
    {
        throw new RangeError(`cache: readers of ${places} places, not 1 to 4095`);
    }
    if (!(Number.isInteger(slots) && slots >= 1 && slots <= 1 << 16))
    {
        throw new RangeError(`cache: ${slots} entries a reader, not 1 to 65536`);
    }
    return (HEAD_WORDS + places * slots) * 4;
};

/** @param {number} id */
const generationOf = id=>(id >>> 12) & GENERATION_MASK;
/** @param {number} generation @param {number} state @param {number} record */
const entryOf = (generation, state, record)=>((generation << GENERATION_SHIFT)
    | (state << STATE_SHIFT) | (record + 1));

/**
 * The entries' words of the cache `index` (`H_ENTRIES`...), or null where
 * the keeper made none.
 *
 * @param {ReturnType<typeof import('./shared.js').viewIndex>} index
 * @param {{ at: number, places: number, slots: number }} where
 */
export function openEntries(index, { at, places, slots }){
    const length = enteredBytes(places, slots) / 4;
    if (index.words.length < at + length)
    {
        index.grown((at + length) * 4);
    }
    const words = new Int32Array(index.words.buffer, at * 4, length);

    /**
     * Takes the thread `id`, said gone, out of every record its entries name:
     * waits a bounded time while one is half made, then leaves each record it
     * held, and counts each it left half made. Nothing where its place is
     * another thread's now.
     *
     * @param {import('./identity.js').Identities} identities @param {number} id
     */
    const takeOut = (identities, id)=>{
        const place = placeOfId(id);
        if (place > places || identities.taken(id))
        {
            return;
        }
        const base = HEAD_WORDS + (place - 1) * slots;
        const generation = generationOf(id);
        /** @param {number} entry */
        const halfMade = entry=>entry !== 0 && entry !== UNDECIDED
            && ((entry >>> GENERATION_SHIFT) & GENERATION_MASK) === generation
            && (entry >>> STATE_SHIFT & 3) !== HELD;
        identities.left(()=>{
            for (let slot = 0; slot < slots; slot++)
            {
                if (halfMade(Atomics.load(words, base + slot)))
                {
                    return true;
                }
            }
            return false;
        }, id);
        for (let slot = 0; slot < slots; slot++)
        {
            const entry = Atomics.load(words, base + slot);
            if (entry === 0 || entry === UNDECIDED
                || ((entry >>> GENERATION_SHIFT) & GENERATION_MASK) !== generation)
            {
                continue;
            }
            if ((entry >>> STATE_SHIFT & 3) !== HELD)
            {
                if (Atomics.compareExchange(words, base + slot, entry, UNDECIDED) === entry)
                {
                    Atomics.add(words, E_UNDECIDED, 1);
                }
                continue;
            }
            // Its own leave, late, is refused by this exchange; this one by its. An
            // entry kept ready, of no record, is only freed.
            if (Atomics.compareExchange(words, base + slot, entry, 0) === entry
                && (entry & RECORD_MASK) !== 0)
            {
                const record = (entry & RECORD_MASK) - 1;
                if (Atomics.sub(index.cover(record), index.at(record) + R_STATE, 1)
                    === RETIRED_LAST)
                {
                    index.letGoOf(record);
                }
                Atomics.add(words, E_TAKEN_OUT, 1);
            }
        }
    };

    /**
     * One reader's entries: `identity`'s place, which every reader of the identity
     * shares - an entry is claimed in its word's one step, so two never take one -
     * and of them those this opening holds, which its close leaves. An entry its
     * place's earlier thread left undecided stays out of use.
     *
     * @param {import('./identity.js').Identity} identity
     */
    const of = identity=>{
        const place = identity.place;
        if (place > places)
        {
            throw new RangeError(`cache: identity place ${place}, past the ${places} the keeper`
                + ' keeps readers\' entries for');
        }
        const base = HEAD_WORDS + (place - 1) * slots;
        const generation = generationOf(identity.id);
        /** The entries seen free here, a stack: a hint, each claimed by its word. */
        const free = new Int32Array(slots);
        let top = 0;
        /** The entries free now, looked for where the stack ran out: another reader's may be. */
        const seeFree = ()=>{
            for (let slot = slots - 1; slot >= 0; slot--)
            {
                if (Atomics.load(words, base + slot) === 0)
                {
                    free[top++] = slot;
                }
            }
        };
        /** 1 for an entry this opening holds, the one kept ready too: what its close leaves. */
        const mine = new Uint8Array(slots);
        /**
         * An entry free claimed as `entry` in its word's one step, this opening's: its
         * slot, -1 where every entry of the place is in use.
         *
         * @param {number} entry
         */
        const claim = entry=>{
            for (let looked = false; ;)
            {
                while (top > 0)
                {
                    const slot = free[--top];
                    if (Atomics.compareExchange(words, base + slot, 0, entry) === 0)
                    {
                        mine[slot] = 1;
                        return slot;
                    }
                }
                if (looked)
                {
                    return -1;
                }
                looked = true;
                seeFree();
            }
        };
        /**
         * An entry this opening keeps ready, held for no record: the next hold is written
         * into it with a plain store, so a read that counted itself in its record (`adopt`)
         * writes its entry with no step between that another reader of the identity could
         * take it in. Claimed after an entry is written, outside its steps.
         */
        const SPARE = entryOf(generation, HELD, -1);
        let ready = -1;
        const keepReady = ()=>{
            if (ready < 0 && !identity.fenced())
            {
                ready = claim(SPARE);
            }
        };
        /**
         * `entry` written into an entry of this opening's, the one kept ready where there
         * is one: its slot. Throws where this thread was said gone, the reader is closed,
         * or every entry of the place is in use.
         *
         * @param {number} entry
         */
        const write = entry=>{
            identity.check();
            if (closed)
            {
                throw new Error('cache: this reader is closed');
            }
            let slot = ready;
            ready = -1;
            if (slot >= 0)
            {
                words[base + slot] = entry;
            }
            else if ((slot = claim(entry)) < 0)
            {
                throw new RangeError(`cache: this reader holds ${slots} records,`
                    + ' every entry its place has (openKeeper readers.slots)');
            }
            return slot;
        };
        /**
         * Entry `slot` let go of: kept ready where none is, else free.
         *
         * @param {number} slot
         */
        const unclaim = slot=>{
            // Plain: a repair that reads it entering or leaving still waits for it.
            if (ready < 0 && !closed)
            {
                words[base + slot] = SPARE;
                ready = slot;
                return;
            }
            words[base + slot] = 0;
            mine[slot] = 0;
            free[top++] = slot;
        };
        let refused = 0;
        let closed = false;
        seeFree();
        keepReady();
        return {
            /**
             * Enters record `record`, its entry written first: the entry, or -1
             * where the record is not hot. Throws where this thread was said
             * gone, or every entry of its is in use.
             *
             * @param {number} record
             */
            enter(record){
                const entering = entryOf(generation, ENTERING, record);
                // Plain stores past the claim: the record's enter, an exchange, orders
                // the first, and a repair waits for the second while it is half made.
                const slot = write(entering);
                if (!index.enter(record))
                {
                    unclaim(slot);
                    return -1;
                }
                words[base + slot] = entering ^ ((ENTERING ^ HELD) << STATE_SHIFT);
                keepReady();
                return slot;
            },
            /**
             * Record `record`, entered by this thread already (a read that went
             * on to hold it), written into an entry of its own: the entry.
             * Throws where this thread was said gone, or every entry is in use.
             *
             * @param {number} record
             */
            adopt(record){
                const slot = write(entryOf(generation, HELD, record));
                keepReady();
                return slot;
            },
            /**
             * Leaves record `record`, entered at `slot`: refused, and counted,
             * where a repair took this thread out of it first.
             *
             * @param {number} slot @param {number} record
             */
            leave(slot, record){
                const view = index.cover(record);
                const word = index.at(record) + R_STATE;
                const held = entryOf(generation, HELD, record);
                if (Atomics.compareExchange(words, base + slot, held,
                    held ^ ((HELD ^ LEAVING) << STATE_SHIFT)) !== held)
                {
                    refused++;
                    return;
                }
                const last = Atomics.sub(view, word, 1) === RETIRED_LAST;
                unclaim(slot);
                if (last)
                {
                    index.letGoOf(record);
                }
            },
            /** Leaves made after a repair took this thread out: a zombie's. */
            refused: ()=>refused,
            /**
             * Leaves every record this opening is still inside - reads held until
             * a promise settles, keeps; another reader of its thread keeps its own -
             * and enters none again: their own leaves, later, are refused. A close
             * never refuses.
             */
            close(){
                closed = true;
                if (ready >= 0 && Atomics.compareExchange(words, base + ready, SPARE, 0) === SPARE)
                {
                    mine[ready] = 0;
                }
                ready = -1;
                for (let slot = 0; slot < slots; slot++)
                {
                    // This opening's, unless a repair took it out (another generation's
                    // may hold the word since).
                    const entry = mine[slot] === 1 ? Atomics.load(words, base + slot) : 0;
                    if (entry !== 0 && entry !== UNDECIDED && (entry >>> STATE_SHIFT & 3) === HELD
                        && (entry & RECORD_MASK) !== 0
                        && ((entry >>> GENERATION_SHIFT) & GENERATION_MASK) === generation)
                    {
                        this.leave(slot, (entry & RECORD_MASK) - 1);
                    }
                }
            },
        };
    };

    return {
        takeOut,
        of,
        /** Entries a repair took out of their records, and those it left undecided. */
        figures: ()=>({ entriesTakenOut: Atomics.load(words, E_TAKEN_OUT),
            entriesUndecided: Atomics.load(words, E_UNDECIDED) }),
    };
}

/**
 * How a reader holds records past a call: through its entries where it has an
 * identity (`enter` answers the entry, -1 where the record is not hot;
 * `adopt` one entered already), the thread's repair given to its identities;
 * else the record's count, and what it is inside counted here. Either way a
 * close leaves every record it is still inside and enters none again, and a
 * leave after it is refused.
 *
 * @param {ReturnType<typeof import('./shared.js').viewIndex>} index
 * @param {import('./identity.js').Identity} [identity]
 */
export function readerEntries(index, identity){
    if (identity === undefined)
    {
        /** The records this reader is inside, by record: how many times. @type {Map<number, number>} */
        const inside = new Map();
        let closed = false;
        let refused = 0;
        /** An enter or an adopt of `record` counted. @param {number} record */
        const into = record=>{
            inside.set(record, (inside.get(record) ?? 0) + 1);
            return 0;
        };
        const open = ()=>{
            if (closed)
            {
                throw new Error('cache: this reader is closed');
            }
        };
        return {
            /** @param {number} record */
            enter: record=>{
                open();
                return index.enter(record) ? into(record) : -1;
            },
            /** @param {number} record */
            adopt: record=>{
                open();
                return into(record);
            },
            /** @param {number} entry @param {number} record */
            leave: (entry, record)=>{
                const times = inside.get(record);
                if (times === undefined)
                {
                    refused++;
                    return;
                }
                if (times === 1)
                {
                    inside.delete(record);
                }
                else
                {
                    inside.set(record, times - 1);
                }
                index.leave(record);
            },
            close(){
                closed = true;
                for (const [record, times] of inside)
                {
                    for (let k = 0; k < times; k++)
                    {
                        index.leave(record);
                    }
                }
                inside.clear();
            },
            refused: ()=>refused,
        };
    }
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('cache: a reader\'s identity is not one (identity.js\'s join)');
    }
    const header = index.header;
    const at = wordAt(header[H_ENTRIES]);
    if (at === 0)
    {
        throw new TypeError('cache: a reader with an identity needs the keeper made with'
            + ' entries for readers (`openKeeper({ readers })`)');
    }
    const entries = openEntries(index, { at, places: header[H_ENTRY_PLACES],
        slots: header[H_ENTRY_SLOTS] });
    const own = entries.of(identity);
    const identities = identity.identities;
    // One repair for all a thread holds in the index: the records it read past a
    // call, and what it claimed or reserved and did not commit.
    const off = identities.onGone(identity.id, id=>{
        entries.takeOut(identities, id);
        index.takeBackOf(id);
    }, false, 'a reader of the cache');
    return {
        enter: own.enter,
        adopt: own.adopt,
        leave: own.leave,
        refused: own.refused,
        close(){
            off();
            own.close();
        },
    };
}
