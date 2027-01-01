/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * identity - the one name a thread goes by in shared memory, and the fence
 * that makes a thread said gone harmless while it still runs.
 *
 * A thread joins a table of identities in the memory (`join`) and is handed
 * an id; every primitive it opens - the pages, quiet's sections, a journal of
 * many writers, a lending - is opened with that identity, and writes the id
 * where it holds something (a lock word, a page taken, a writer's word, a
 * side). One thread, one id, everywhere.
 *
 * A browser says nothing when a worker it terminated has stopped: the worker
 * may run on for a while, and it cannot say so itself. So a host says a
 * thread gone (`gone`) as soon as it decides it is finished, terminated or
 * not, and Cellar makes that early word safe. `gone` first fences the id: its
 * word in the table changes, and every entry point of every primitive that
 * changes shared memory loads the word of its own identity before its first
 * store and throws `Fenced` where it is not its own any more - one load. A
 * thread fenced makes no change from its next entry on.
 *
 * It may be inside one when fenced: past the check, between two stores. So
 * each primitive's repair waits, a bounded time, for the id to leave what it
 * holds that it holds only inside a call - a lock word naming it, a writer's
 * word at work, a section - and then repairs from the words, as it would for
 * a thread that died there. The bound is `GONE_BOUND_MS`, 1 s: those holds
 * last microseconds, and a thread that is not run for a second is one the
 * system starved, not one that is slow. The risk left: a thread fenced while
 * inside such a call, and not run for longer than the bound, wakes and makes
 * the rest of that one call's stores after the repair - into state the repair
 * made anew. Its next call is refused. Memory it was handed before it was
 * fenced (a page it took, a range it reserved) is its own to write until it
 * stops: no fence can stop a plain store, so a host gives such memory to
 * another thread only once it knows the thread stopped, or after the bound.
 *
 * A repair is one a second `gone` makes the same, so a host may say a thread
 * gone again. The id's place in the table is freed once every repair this
 * opening knows (`onGone`) has run, and the next thread to join it is handed
 * another generation: a zombie still holding the old id stays fenced.
 *
 * A place's word: its generation in the upper 30 bits, and its state - free,
 * live, fenced, or fenced and over: its thread is known to run no more (`gone`'s
 * `ended`), so no repair on any thread waits for it to leave a call. An id: the
 * generation's low 19 bits above the place's number
 * (1 to 4095): a zombie is mistaken for a new thread only after 2^19 threads
 * joined that one place since.
 */

import { WrongLayout, bufferTo, bytesOptions } from './bytes.js';
import { CannotWait, awake, awakeBy, mayBlock, pause, sharedOnly, waitForAsync, whole }
    from './bell.js';

/** A place's states. */
const FREE = 0;
const LIVE = 1;
const FENCED = 2;
const OVER = 3;
const STATES = 3;
/** The head: the places' count, then figures: the ids fenced, and the waits that ran out. */
// Older tables released a slot without notifying waiters. An old
// opening rejects the tagged count before joining as a silent writer.
const IDENTITY_LAYOUT = -0x49440000;
const H_COUNT = 0;
const H_FENCED = 1;
const H_BOUND = 2;
const H_WAIT = 3;
const HEAD_WORDS = 4;
/** An id's place, its low bits; its generation above. */
const PLACE_BITS = 12;
const PLACE_MASK = (1 << PLACE_BITS) - 1;
const GENERATION_MASK = 0x7ffff;

/** The most places a table of identities has: a word a place sized by it holds any thread's. */
export const MOST_PLACES = PLACE_MASK;

/**
 * An id's place in its table, 1 to its count: the index of a primitive's own
 * word for the thread (its quiet slot, its journal writer's word).
 *
 * @param {number} id
 */
export const placeOfId = id=>whole('identity', 'an id', id, 1, 0x7fffffff) & PLACE_MASK;

/** How long a repair waits for a fenced thread to leave what it holds inside a call. */
export const GONE_BOUND_MS = 1000;

/** The words after a table's places, for `openQuiet` with a slot a place: its two and those. */
const looksWords = (/** @type {number} */ count)=>2 + count;
/**
 * The bytes a table of `count` identities takes.
 *
 * @param {{ count: number }} options
 */
export const identitiesBytes = options=>{
    const count = whole('identity', 'a count of places',
        bytesOptions('identitiesBytes', '{ count }', options).count, 1, PLACE_MASK);
    return (HEAD_WORDS + 1 + count + looksWords(count)) * 4;
};

/**
 * One end of a two-sided primitive (a link's side, a channel's client or
 * server), which one opening holds at a time: what it keeps of the stream -
 * names it was sent, a record coming in parts, answers owed to its requests -
 * is its own, and a second opening would read another's. Word `at` of `words`
 * holds the opening's identity, or, with none, a number of its own (negative,
 * from the counter word `counter`); the word after it is the identity while it
 * is inside a call that reads or writes the end (`enter`, `leave`).
 *
 * An end held by a live identity, or by an opening of no identity, is refused
 * to another opening. One held by an identity said gone is taken over: as
 * `gone` does, the new opening waits, `GONE_BOUND_MS` at most, for the old one
 * to leave a call it was inside, and the old one, a zombie that goes on, is
 * refused at its next call - `Fenced` at its fence, or at the owner word it no
 * longer holds - before its first store into the end. An opening of no identity
 * is checked by nothing and holds its end for the primitive's life: nobody can
 * say it gone.
 *
 * @param {Int32Array} words @param {number} at @param {number} counter
 * @param {Identity | undefined} identity @param {string} what
 */
export const openEnd = (words, at, counter, identity, what)=>{
    // A fenced thread claims no end, free or a dead one's.
    identity?.check();
    const busy = at + 1;
    const mine = identity !== undefined ? identity.id
        : -((Atomics.add(words, counter, 1) & 0x3fffffff) + 1);
    /** @type {number} */
    let held;
    for (;;)
    {
        held = Atomics.load(words, at);
        if (held !== 0 && !(held > 0 && identity !== undefined && identity.identities.freed(held)))
        {
            throw new Error(`${what} is open already, by ${held > 0 ? `identity ${held}`
                : 'an opening with no identity'}: one opening an end at a time`);
        }
        if (Atomics.compareExchange(words, at, held, mine) === held)
        {
            if (held > 0 && identity !== undefined)
            {
                // The old holder's call under way, waited out as gone waits: it saw
                // the word still its own before this took it, or sees it is not.
                leftEnd(words, at, held, identity.identities);
            }
            break;
        }
    }
    let depth = 0;
    const plain = identity === undefined;
    /**
     * `enter`'s outermost entry of an end held with an identity: marked inside, its
     * fence and holder looked at - apart from `enter`, whose size is every call's.
     */
    const enterHeld = ()=>{
        const own = /** @type {NonNullable<typeof identity>} */ (identity);
        // Said inside first, its fence and the end looked at after: a gone
        // fences, then reads this word, and a take-over takes the end, then
        // reads it - one of the two sees the other. Marked from free only: a
        // mark there already is a former owner's, fenced, taken over only by
        // the owner once it has seen the end is its own, never by the former.
        for (let was = Atomics.compareExchange(words, busy, 0, mine); was !== 0 && was !== mine;
            was = Atomics.compareExchange(words, busy, was, mine))
        {
            if (own.fenced() || Atomics.load(words, at) !== mine)
            {
                depth = 0;
                throw new Fenced(mine);
            }
        }
        if (own.fenced() || Atomics.load(words, at) !== mine)
        {
            // Its own mark cleared, never the owner's after it.
            Atomics.compareExchange(words, busy, mine, 0);
            depth = 0;
            throw new Fenced(mine);
        }
    };
    return {
        /**
         * Inside a call that reads or writes the end: throws `Fenced` where this
         * opening's thread was said gone or its end was taken over. Calls inside
         * one another enter once.
         */
        enter(){
            if (!plain && depth++ === 0)
            {
                enterHeld();
            }
        },
        /**
         * Throws `Fenced` where this opening's thread was said gone or its end
         * was taken over: a call's first look, before anything of it is kept.
         */
        check(){
            if (!plain)
            {
                identity.check();
                if (Atomics.load(words, at) !== mine)
                {
                    throw new Fenced(mine);
                }
            }
        },
        /** Out of the call `enter` began. */
        leave(){
            if (!plain && depth > 0 && --depth === 0)
            {
                Atomics.compareExchange(words, busy, mine, 0);
            }
        },
        /** The end free again, where this opening still holds it. */
        release(){
            Atomics.compareExchange(words, at, mine, 0);
        },
        /** Whether this opening still holds the end: not where it was taken over. */
        holds: ()=>Atomics.load(words, at) === mine,
        /** The identity said gone this opening took the end from, 0 where it was free. */
        took: held > 0 ? held : 0,
    };
};

/**
 * A call identity `id` was inside on end `at` (`openEnd`'s, its word after
 * holding the identity while inside) waited out, `GONE_BOUND_MS` at most, and
 * the word cleared: what a take-over of the end and a repair of `id` wait for
 * before they go on from the words.
 *
 * @param {Int32Array} words @param {number} at @param {number} id
 * @param {Identities} identities
 */
export const leftEnd = (words, at, id, identities)=>{
    identities.left(()=>Atomics.load(words, at + 1) === id, id);
    Atomics.compareExchange(words, at + 1, id, 0);
};

/** What an entry point of a fenced identity throws: the thread was said gone. */
export class Fenced extends Error {
    /** @param {number} id */
    constructor(id){
        super(`identity: ${id} was said gone, and makes no change`);
        this.name = 'Fenced';
    }
}

/**
 * What taking a lock throws where its holder is live and held it past
 * `GONE_BOUND_MS`: a thread that died unseen - its host has not fenced it - is
 * an error the caller sees, never a hang. Once the host fences the holder, the
 * call made again repairs it on the way (`lockOwned`).
 */
export class LockHeld extends Error {
    /** @param {string} lock @param {number} holder @param {number} waitedMs */
    constructor(lock, holder, waitedMs){
        super(`${lock}: the lock is held by identity ${holder}, live, for`
            + ` ${Math.round(waitedMs)} ms: fence it if its thread ended`);
        this.name = 'LockHeld';
        this.lock = lock;
        this.holder = holder;
        this.waitedMs = waitedMs;
    }
}

/** Spins between two looks at the clock while a lock is held: the free path reads none. */
const SPINS_A_LOOK = 1024;

/**
 * Word `index` of `words` (an `Int32Array` over shared memory, its word 0 when
 * free) taken as a lock by `identity`, its id stored there - the one lock of
 * every primitive whose holder is a thread, and a host's. Free, one
 * compare-exchange. Held by a thread fenced or gone, `repair(holder)` runs
 * first - what the holder's `gone` runs for that lock: what it left half done
 * mended, the lock broken (`breakOwned`) - and the take goes on; with no
 * `repair`, or one that left the word the holder's, the lock is broken here.
 * Held by a live thread, it is spun on, never slept on: a holder holds it
 * around a few stores. `GONE_BOUND_MS` at most from when that holder was first
 * seen, then `LockHeld` naming `name`, the holder and the wait. A thread that
 * may not block (a page's own: `mayWait`) waits no longer than that in all,
 * whoever holds it: past the bound with the lock passed from holder to holder
 * meanwhile, `CannotWait` - such a thread is never spun for ever. A thread
 * fenced while it waits stops with `Fenced`. Not reentrant: a lock its own
 * holder takes again is held past the bound. Let go of with `unlockOwned`.
 *
 * @param {Int32Array} words @param {number} index @param {Identity} identity
 * @param {((holder: number) => unknown) | null} repair @param {string} name
 */
export function lockOwned(words, index, identity, repair, name){
    if (Atomics.compareExchange(words, index, 0, identity.id) !== 0)
    {
        contended(words, index, identity, repair, name);
    }
}

/**
 * The lock `lockOwned` took let go of, where `identity` still holds it: false
 * where it does not - broken free of it while its thread was said gone - and
 * then nothing is changed, the lock another's now.
 *
 * @param {Int32Array} words @param {number} index @param {Identity} identity
 */
export const unlockOwned = (words, index, identity)=>Atomics.compareExchange(words, index,
    identity.id, 0) === identity.id;

/**
 * The lock of word `index` broken where `holder`, a thread fenced or said gone,
 * holds it: waited for while it still holds it (`GONE_BOUND_MS` at most, as a
 * repair waits for a thread inside a call), then the word cleared where it is
 * still the holder's. Whether it broke it: a repair counts that. It fences
 * nothing: a repair's caller fenced the holder (`gone` does, and `lockOwned`
 * meets only a holder not live), and a thread giving back its own (a close)
 * holds no lock to break.
 *
 * @param {Int32Array} words @param {number} index @param {number} holder
 * @param {Identities} identities
 */
export const breakOwned = (words, index, holder, identities)=>{
    identities.left(()=>Atomics.load(words, index) === holder, holder);
    return Atomics.compareExchange(words, index, holder, 0) === holder;
};

/**
 * The lock of word `index` taken by `identity` for a repair of `holder`, a thread
 * fenced or said gone: where `holder` holds it, passed straight from it once it
 * left (`GONE_BOUND_MS` at most, as `breakOwned` waits), so no thread takes it
 * between the break and the repair and meets what the holder left half done;
 * else taken as `lockOwned` takes it. Whether it was the holder's (a repair
 * counts a lock broken). Let go of with `unlockOwned`.
 *
 * @param {Int32Array} words @param {number} index @param {Identity} identity
 * @param {number} holder @param {((holder: number) => unknown) | null} repair
 * @param {string} name
 */
export function lockForRepair(words, index, identity, holder, repair, name){
    identity.identities.left(()=>Atomics.load(words, index) === holder, holder);
    if (Atomics.compareExchange(words, index, holder, identity.id) === holder)
    {
        return true;
    }
    lockOwned(words, index, identity, repair, name);
    return false;
}

/**
 * `lockOwned`'s wait, apart so the free path stays small.
 *
 * @param {Int32Array} words @param {number} index @param {Identity} identity
 * @param {((holder: number) => unknown) | null} repair @param {string} name
 */
function contended(words, index, identity, repair, name){
    const pages = !mayBlock();
    let seen = 0;
    let since = 0;
    let began = -1;
    for (let spins = 1; ; spins++)
    {
        const holder = Atomics.load(words, index);
        if (holder === 0)
        {
            if (Atomics.compareExchange(words, index, 0, identity.id) === 0)
            {
                return;
            }
            continue;
        }
        if (holder !== identity.id && !identity.identities.live(holder))
        {
            repair?.(holder);
            // Broken whatever the repair did: a repair that left it would be run
            // again and again.
            breakOwned(words, index, holder, identity.identities);
            seen = 0;
            continue;
        }
        if (spins % SPINS_A_LOOK === 0)
        {
            identity.check();
            const now = performance.now();
            began = began < 0 ? now : began;
            if (holder !== seen)
            {
                seen = holder;
                since = now;
            }
            // One whose end this very thread is to be told of: waited for here, it never would.
            if (identity.identities.awaited(holder))
            {
                throw new LockHeld(name, holder, now - since);
            }
            if (now - since > GONE_BOUND_MS)
            {
                throw new LockHeld(name, holder, now - since);
            }
            if (pages && now - began > GONE_BOUND_MS)
            {
                throw new CannotWait(`${name}: a lock passed from holder to holder for`
                    + ` ${Math.round(now - began)} ms`, 'a worker');
            }
        }
    }
}

/**
 * The table of identities of `count` places at byte `at` of `memory`
 * (`identitiesBytes({ count })`, zero when first opened). Every thread opens it
 * the same way.
 *
 * @param {{ memory: WebAssembly.Memory | ArrayBufferLike, at: number, count: number,
 *     boundMs?: number }} where  `boundMs`: how long a repair through this opening waits
 *     for a fenced thread to leave a call (`GONE_BOUND_MS` by default; a test whose
 *     threads are stopped for good shortens it)
 */
export function openIdentities({ memory, at, count, boundMs: bound = GONE_BOUND_MS }){
    const bytes = identitiesBytes({ count });
    const buffer = sharedOnly(bufferTo(memory, at + bytes), 'identity');
    whole('identity', 'a place', at, 0, buffer.byteLength - bytes);
    if (at % 4 !== 0)
    {
        throw new RangeError(`identity: a place of ${at}, not a multiple of 4`);
    }
    const words = new Int32Array(buffer, at, bytes / 4);
    const tag = Atomics.compareExchange(words, H_COUNT, 0, IDENTITY_LAYOUT + count);
    if (tag !== 0 && tag !== IDENTITY_LAYOUT + count)
    {
        const said = tag - IDENTITY_LAYOUT;
        if (said < 1 || said > PLACE_MASK)
        {
            throw new WrongLayout('identity', { at });
        }
        throw new RangeError(`identity: the table at ${at} is of ${said} places, not ${count}`);
    }
    /** @param {number} id */
    const placeOf = id=>{
        const place = whole('identity', 'an id', id, 1, 0x7fffffff) & PLACE_MASK;
        if (place < 1 || place > count)
        {
            throw new RangeError(`identity: ${id} is no id of this table`);
        }
        return HEAD_WORDS + place;
    };
    /** Whether `word` is of `id`'s generation. @param {number} word @param {number} id */
    const ofId = (word, id)=>((word >>> 2) & GENERATION_MASK) === id >>> PLACE_BITS;
    /**
     * The repairs known here, each with the id of the opening that gave it: those
     * asked to run first (the newest of them first), then the rest in the order
     * given. Sets, so that an opening's close takes its own off at once however
     * many there are.
     *
     * @type {Set<[number, (id: number) => void, string]>}
     */
    const firstRepairs = new Set();
    /** @type {Set<[number, (id: number) => void, string]>} */
    const repairs = new Set();
    /** The repairs known here, in the order a gone runs them. */
    const repairsInOrder = ()=>[...firstRepairs].reverse().concat([...repairs]);
    /** The repairs of the openings of `id` dropped: how many. @param {number} id */
    const dropRepairsOf = id=>{
        let dropped = 0;
        for (const set of [firstRepairs, repairs])
        {
            for (const entry of set)
            {
                if (entry[0] === id)
                {
                    set.delete(entry);
                    dropped++;
                }
            }
        }
        return dropped;
    };
    /**
     * The repairs a gone that threw had run, by the id it was for: the next gone of
     * it runs the rest.
     *
     * @type {Map<number, Set<[number, (id: number) => void, string]>>}
     */
    const cutShort = new Map();
    /** How the gone under way was told (`gone`'s `ended`, `awaits`). */
    let ended = false;
    /** @type {((holder: number) => boolean) | null} */
    let awaits = null;
    /** `id`, fenced, said over in its own word, for a repair on any thread. @param {number} id */
    const sayOver = id=>{
        const word = placeOf(id);
        const was = Atomics.load(words, word);
        ofId(was, id) && (was & STATES) === FENCED
            && Atomics.compareExchange(words, word, was, was | OVER);
    };
    /** `gone`'s work. @param {number} id */
    const goneNow = id=>{
        // Fenced now, or gone before: the repairs run again either way (each
        // is the same made twice), so a host that says it again mends what
        // a zombie still did after the first.
        const fenced = self.fence(id);
        ended && sayOver(id);
        // Each repair run once a gone: one that threw (`LockHeld`) leaves those run
        // before it done, and the gone said again goes on from it.
        const ran = cutShort.get(id) ?? new Set();
        cutShort.set(id, ran);
        // Over the repairs as the gone began: one taken off meanwhile (its opening
        // closed by another's repair) shifts none past, and is not run.
        for (const entry of repairsInOrder())
        {
            if (entry[0] !== id && !ran.has(entry)
                && (repairs.has(entry) || firstRepairs.has(entry)))
            {
                entry[1](id);
                ran.add(entry);
            }
        }
        cutShort.delete(id);
        // Its own openings here are finished with it: their repairs would
        // refuse at their fence when another id is said gone after.
        dropRepairsOf(id);
        const word = placeOf(id);
        const was = Atomics.load(words, word);
        if (ofId(was, id) && (was & FENCED) !== 0)
        {
            Atomics.compareExchange(words, word, was, (was & ~STATES) | FREE);
            Atomics.notify(words, word);
        }
        return fenced;
    };
    const self = {
        count,
        /** The words of the threads that look at another space's (`Pages.lookIn`): a quiet's.
         * @internal */
        looks: { memory, at: at + (HEAD_WORDS + 1 + count) * 4, slots: count },
        /**
         * A place for this thread: its identity, which every primitive it opens
         * is given. Throws where every place is taken.
         *
         * @returns {Identity}
         */
        join(){
            for (let place = 1; place <= count; place++)
            {
                const was = Atomics.load(words, HEAD_WORDS + place);
                if ((was & STATES) !== FREE)
                {
                    continue;
                }
                // A new generation each time: an id said gone before stays fenced.
                const mine = ((((was >>> 2) + 1) & 0x3fffffff) << 2) | LIVE;
                if (Atomics.compareExchange(words, HEAD_WORDS + place, was, mine) === was)
                {
                    return identityOf(words, place, mine, self);
                }
            }
            throw new RangeError(`identity: all ${count} places are taken`);
        },
        /**
         * The identity of `id`, a place another thread joined for this one: a run
         * takes a worker's place before the worker starts (`attach`), so the run
         * knows its id from the first, and the worker takes it up here. Throws
         * where `id` is not live.
         *
         * @internal
         * @param {number} id
         * @returns {Identity}
         */
        adopt(id){
            const word = placeOf(id);
            const mine = Atomics.load(words, word);
            if (!ofId(mine, id) || (mine & STATES) !== LIVE)
            {
                throw new Fenced(id);
            }
            return identityOf(words, word - HEAD_WORDS, mine, self);
        },
        /**
         * Fences `id`: its entry points refuse from now on. False where the id is
         * not live nor fenced any more (its place freed, or joined again).
         *
         * @internal
         * @param {number} id
         */
        fence(id){
            const word = placeOf(id);
            for (let was = Atomics.load(words, word); ofId(was, id);
                was = Atomics.load(words, word))
            {
                if ((was & FENCED) !== 0)
                {
                    return true;
                }
                if ((was & STATES) !== LIVE)
                {
                    return false;
                }
                if (Atomics.compareExchange(words, word, was, (was & ~STATES) | FENCED) === was)
                {
                    Atomics.add(words, H_FENCED, 1);
                    return true;
                }
            }
            return false;
        },
        /**
         * Waits, `GONE_BOUND_MS` at most, while `holds()` says fenced thread `id` is
         * still inside a call; whether it left. Not at all, nor any longer, once it is known
         * to be over. A wait that ran out is counted: the repair goes on as for a thread that
         * died there.
         *
         * @internal
         * @param {() => boolean} holds @param {number} id @param {number} [boundMs]
         */
        left(holds, id, boundMs = bound){
            const until = performance.now() + boundMs;
            const pauses = mayBlock();
            const word = placeOf(id);
            while (holds())
            {
                const now = Atomics.load(words, word);
                if ((ofId(now, id) && (now & STATES) === OVER) || performance.now() > until)
                {
                    Atomics.add(words, H_BOUND, 1);
                    return false;
                }
                if (pauses)
                {
                    pause(1);
                }
            }
            return true;
        },
        /**
         * A repair to run when an id is said gone through this opening: each
         * primitive opened here with an identity of this table gives its own,
         * with that identity's id - a repair is not run for its own opening's.
         *
         * @param {number} owner @param {(id: number) => void} repair
         * @param {boolean} [first]  run before those given before it: a repair
         *     whose records another's depends on (the frames' before the pages')
         * @param {string} [what]  the opening's name, for `openings`
         * @returns {() => void}  the repair taken off again: an opening's `close`
         */
        onGone(owner, repair, first = false, what = 'an opening'){
            // An opening by a thread said gone repairs nothing: its repair would
            // refuse at its own fence when another id is said gone after. So the
            // opening is refused here, for every primitive at once.
            if (!self.live(owner))
            {
                throw new Fenced(owner);
            }
            /** @type {[number, (id: number) => void, string]} */
            const entry = [owner, repair, what];
            const set = first ? firstRepairs : repairs;
            set.add(entry);
            return ()=>{
                set.delete(entry);
            };
        },
        /**
         * What is open here with `id` and not closed yet, by name, in the order opened.
         *
         * @param {number} id @returns {string[]}
         */
        openings: id=>[...firstRepairs, ...repairs].filter(([owner])=>owner === id)
            .map(([, , what])=>what),
        /**
         * `id`'s thread ends of its own: every repair its openings gave here
         * dropped, then its place freed. Its openings should be closed first;
         * one that is not is finished with it all the same, and counted: how
         * many repairs were still there.
         *
         * @param {number} id
         */
        part(id){
            const dropped = dropRepairsOf(id);
            const word = placeOf(id);
            const was = Atomics.load(words, word);
            if (ofId(was, id) && (was & STATES) === LIVE)
            {
                Atomics.compareExchange(words, word, was, (was & ~STATES) | FREE);
                Atomics.notify(words, word);
            }
            return dropped;
        },
        /**
         * `id`'s thread is finished, stopped or not: fenced, every repair known
         * here run (each waits for it to leave what it holds inside a call),
         * then its place freed. False where the id was gone already: its
         * repairs run again all the same, mending what a zombie did after the
         * first `gone`, and nothing else. A gone that threw part way (a repair
         * met a lock a live thread holds: `LockHeld`) said again runs the
         * repairs it had not run, none of those it had twice.
         *
         * @param {number} id
         * @param {{ ended?: boolean, awaits?: ((holder: number) => boolean) | null }} [how]
         *     `ended`: its thread is known to run no more, so no repair waits for it to leave
         *     a call; `awaits`: of a live thread that holds a lock a repair needs, whether its
         *     end comes by this thread's event loop, which stands meanwhile: `LockHeld` is
         *     thrown then with no wait, and the gone said again once that end was told
         */
        gone(id, { ended: itEnded = false, awaits: itAwaits = null } = {}){
            const endedWas = ended;
            const awaitsWas = awaits;
            ended = itEnded;
            awaits = itAwaits;
            try
            {
                return goneNow(id);
            }
            finally
            {
                ended = endedWas;
                awaits = awaitsWas;
            }
        },
        /**
         * Whether `holder`'s end is awaited by the gone under way (`gone`'s `awaits`).
         *
         * @internal
         * @param {number} holder
         */
        awaited: holder=>awaits !== null && awaits(holder),
        /**
         * Whether `id`'s place is another thread's now - joined again since `id`
         * was freed: a repair that finds a word by place, not by id, leaves it.
         *
         * @internal
         * @param {number} id
         */
        taken: (/** @type {number} */ id)=>{
            const was = Atomics.load(words, placeOf(id));
            return (was & STATES) !== FREE && !ofId(was, id);
        },
        /**
         * Whether `id` was said gone to the end: its place freed, or joined again
         * since. A fenced id is not: its repairs may still be running; nor is an
         * id of no place of this table (another table's, or a word that is no id).
         *
         * @param {number} id
         */
        freed: (/** @type {number} */ id)=>{
            // An id of no place of this table was never freed here: a caller
            // reads it as held, not as a wrong argument.
            const place = Number.isInteger(id) && id > 0 ? id & PLACE_MASK : 0;
            if (place < 1 || place > count)
            {
                return false;
            }
            const was = Atomics.load(words, HEAD_WORDS + place);
            return !ofId(was, id) || (was & STATES) === FREE;
        },
        /**
         * `freed()` once `id`'s place is free or another's (`waitFreed`), from this thread's
         * event loop: a watch that stands beside many waits, so it holds no Node thread and
         * makes nothing while the id lives. The function that ends it; ended before the
         * table is used again.
         *
         * @param {number} id @param {() => void} freed
         */
        watchFreed(id, freed){
            const word = placeOf(id);
            const watch = { asleep: false, ended: false, idle: true, over: ()=>{
                if (!watch.ended)
                {
                    look();
                }
            } };
            const look = ()=>{
                const seen = Atomics.load(words, word);
                if (!ofId(seen, id) || (seen & STATES) === FREE)
                {
                    watch.ended = true;
                    freed();
                    return;
                }
                void waitForAsync(words, word, seen, H_WAIT, Infinity, -1, word, watch);
            };
            look();
            return ()=>{
                if (!watch.ended)
                {
                    watch.ended = true;
                    if (watch.asleep)
                    {
                        Atomics.notify(words, word);
                        awakeBy(watch, words, H_WAIT);
                    }
                }
            };
        },
        /**
         * Wait through fencing and the last repair, including one made
         * through another opening. Cancel before reusing the table.
         * @param {number} id
         */
        waitFreed(id){
            const word = placeOf(id);
            const quit = { asleep: false, ended: false };
            const wait = async()=>{
                while (!quit.ended)
                {
                    const seen = Atomics.load(words, word);
                    if (!ofId(seen, id) || (seen & STATES) === FREE)
                    {
                        return true;
                    }
                    await waitForAsync(words, word, seen, H_WAIT, Infinity, -1, word, quit);
                }
                return false;
            };
            return {
                promise: wait(),
                cancel(){
                    if (!quit.ended)
                    {
                        quit.ended = true;
                        if (quit.asleep)
                        {
                            Atomics.notify(words, word);
                            awake(words, H_WAIT);
                        }
                    }
                },
            };
        },
        /** Whether `id` is live: joined, not fenced. @param {number} id */
        live: (/** @type {number} */ id)=>{
            const was = Atomics.load(words, placeOf(id));
            return ofId(was, id) && (was & STATES) === LIVE;
        },
        /**
         * The places live and fenced now, the ids fenced, the waits that ran out,
         * and the repairs this thread's openings hold here.
         */
        figures(){
            let live = 0;
            let fenced = 0;
            for (let place = 1; place <= count; place++)
            {
                const state = Atomics.load(words, HEAD_WORDS + place) & STATES;
                live += state === LIVE ? 1 : 0;
                fenced += (state & FENCED) !== 0 ? 1 : 0;
            }
            // `repairs`: those this thread's openings gave here and still hold, so an
            // opening never closed shows.
            return { live, fenced, fencedEver: Atomics.load(words, H_FENCED),
                boundsReached: Atomics.load(words, H_BOUND),
                repairs: repairs.size + firstRepairs.size };
        },
    };
    return self;
}

/** @type {WeakMap<object, { word: number, mine: number }>} */
const fences = new WeakMap();
/**
 * The word that is a thread's while it is not said gone, by its number in the memory, and what it
 * then is: for a module of wasm that looks as `identity.check` does.
 *
 * @param {object} identity
 */
export const fenceOf = identity=>/** @type {{ word: number, mine: number }} */ (
    fences.get(identity));

/**
 * A thread's identity.
 *
 * @param {Int32Array} words @param {number} place @param {number} mine
 * @param {Identities} identities
 */
function identityOf(words, place, mine, identities){
    const word = HEAD_WORDS + place;
    const id = (((mine >>> 2) & GENERATION_MASK) << PLACE_BITS) | place;
    const identity = {
        /** The id: what this thread writes where it holds something. */
        id,
        /** Its place in the table, 1 to its count: an index of per-thread words. */
        place,
        /** The table it is a place of. @type {Identities} */
        identities,
        /** Throws `Fenced` where this thread was said gone: one load. */
        check(){
            if (Atomics.load(words, word) !== mine)
            {
                throw new Fenced(id);
            }
        },
        /** Whether this thread was said gone. */
        fenced: ()=>Atomics.load(words, word) !== mine,
        /**
         * Throws `Fenced` where this thread's place is not its own any more:
         * freed by its `gone`, or another thread's. A call that only lets go of
         * what the thread holds (quiet's `leave`) checks this, not `check`: a
         * thread fenced inside its section leaves it, and the wait of `gone`
         * ends then rather than at its bound.
         */
        holds(){
            const now = Atomics.load(words, word);
            if (now !== mine && ((now & FENCED) === 0 || (now | OVER) !== (mine | OVER)))
            {
                throw new Fenced(id);
            }
        },
        /**
         * This thread's place given back, as it ends of its own, its repairs dropped:
         * how many were still there (`Identities.part`).
         */
        part(){
            return identities.part(id);
        },
    };
    fences.set(identity, { word: words.byteOffset / 4 + word, mine });
    return identity;
}

/** @typedef {ReturnType<typeof openIdentities>} Identities */
/** @typedef {ReturnType<typeof identityOf>} Identity */
