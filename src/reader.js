/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache as one thread uses it: names looked up and hot bodies read in
 * place, with no word to the keeper; room to write asked of the keeper and
 * the body written straight into its segment, then made hot by the writer
 * itself.
 *
 * A body is read only inside `with`: the record counts the reader while the
 * callback runs, or until the promise it returned settles, and the keeper
 * takes no body a reader is in. A view kept past that would see whatever the
 * keeper put there next. The count is one
 * word of the record, no thread's in particular: a thread terminated inside
 * `with` stays counted, and the body stays hot and its room held for the run.
 * Only the host knows a thread died, and a count taken back by time would
 * take a body from a reader that was only slow.
 *
 * Every body lies in the one memory this thread was handed with the index
 * (`shared.memory`), a record saying where: nothing else reaches it.
 */

import {
    CLAIMED, COLD, F_HELD, F_NO_DISK, F_OWNED, F_ZERO, GONE, HOT, H_COMMITS, H_COMMIT_SLEEPS,
    H_COUNT,
    H_NAMES, H_TABLE_GENERATION, H_TICK, MOVING, PLACE_WORDS, P_ID, P_MARK, P_OFFSET,
    P_SEGMENT, REFUSED_GONE, REFUSED_HELD, REFUSED_MAKING, REFUSED_RECORD, REFUSED_THERE,
    RETIRED, RETIRED_WRITING, R_FLAGS, R_LENGTH, R_NAME, R_NAME_LENGTH, R_OFFSET,
    R_OWNER, R_STATE, R_TICK,
    WRITING,
    checkName,
    checkReserve, stateOf, stateWord, viewIndex, wordPlace,
} from './shared.js';
import { bufferTo, buffersOf, bytesKept, bytesOf, keptEnd, viewReaching } from './bytes.js';
import { readUnits } from './text.js';
import { readerEntries } from './entered.js';
import { checkTimeout, deadlineOf, mayBlock, waitUntil, waitUntilAsync } from './bell.js';
import { isShared } from './memory64.js';
import { placeOfId } from './identity.js';
import { PAGE_BYTES, RoomRefused } from './pages.js';

/**
 * What the reader asks the keeper: `reserve`, `raise` and `drop` answer at
 * once, across a link by a blocking call; `raiseLater` is not waited on.
 * A reserve asks with its flags (`reserveFlags`) and the identity it is made
 * for (0 for none: `Keeper.reserve`'s `owner`), and is answered in the words of
 * the reader's own place (`P_ID`...), its offset the memory's: true where room
 * was granted.
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * @typedef {Object} KeeperCalls
 * @property {(name: string, length: number, flags: number, place: Int32Array,
 *     owner?: number) => boolean} reserve
 * @property {(name: string, owner: number, place: Int32Array) => boolean} [claim]
 *     `Keeper.claim`, for `claim`
 * @property {(name: string, place?: Int32Array) => boolean} raise  refused for room, why
 *     said in `place` as a reserve's refusal says it (`P_ID`, negated), 0 where it says nothing
 * @property {(name: string) => void} raiseLater
 * @property {(name: string) => void} drop
 * @property {(name: string, place?: Int32Array) => Promise<boolean>} [raiseAsync]  `raise` not
 *     blocking, for `keepLater`
 * @property {(name: string) => boolean} [coolNow]  `Keeper.coolNow`, for `coolNow`
 * @property {(prefix: string) => { bodies: number, bytes: number, waiting: number }} [release]
 *     `Keeper.release`, for `dropPrefix`
 * @property {(name: string) => void} [need]  `Keeper.need`
 * @property {(name: string) => void} [needNoMore]  `Keeper.needNoMore`
 * @property {boolean} ownThread  true where the keeper is this thread's (`Keeper.calls`), its
 *     packs opening on a turn of this thread's loop, which a blocking wait never gives (an
 *     urgent reserve's `'not-ready'` refused at once); false for another thread's (a remote
 *     client's `keeper`)
 */

/**
 * How long an urgent reserve waits at most for the bodies that would make its
 * room to stop being busy, in ms: as long as a place waits for the frames
 * (`pages.withRoom`).
 */
const URGENT_MS = 1000;

/** What a refusal of the keeper's says (`REFUSED_*`), by its code. */
const NO_ROOM_REASONS = /** @type {const} */ ([undefined, 'large', 'record', 'busy', 'disk',
    'nothing', 'not-ready', undefined, undefined, undefined, 'held']);

/**
 * Room an urgent reserve could not have (`reserve(name, length, flags, { urgent: true })`),
 * or a cold body waited on (`with`'s `wait`, `keep`) could not be brought back into, and
 * why (`reason`): `'large'`, larger than the budget ever holds; `'record'`, the index has
 * no record left for the name; `'disk'`, the disk refused a body that could leave only
 * through it; `'nothing'`, nothing that could leave by itself makes the room (held memory,
 * only copies with no disk, the budget others' takes hold); `'busy'`, the bodies that would
 * make it are read, written or moved - by this thread's own holds alone, at once, as no wait
 * of its own lets them go, else for the whole wait; `'not-ready'`, a body that could
 * leave only through the disk waits for the keeper's first pack to open - at once on the
 * keeper's own thread, whose loop the open ends on, else once the wait ran out;
 * `'held'`, the memory refused the range though the budget has it - its room is other
 * takers' (pages placed or taken by others), none given back within the wait; the account's
 * limit is never passed for it, as it is the one bound of the memory;
 * `'cannot-wait'`, they are busy and this thread may not block for them (a page's own
 * thread). Spans and a memory's places refuse by it too (`what`): `'pieces'`, no free
 * block of the spans holds a span that long; `'after'`, a place grown (`grow`) finds the
 * room right after it held. `reason` is an open set: a minor version may add a value, so
 * code that branches on it keeps a default branch.
 */
export class NoRoom extends RangeError {
    /**
     * @param {string} name @param {number} length
     * @param {'large' | 'record' | 'disk' | 'nothing' | 'busy' | 'not-ready' | 'held'
     *     | 'cannot-wait' | 'pieces' | 'after'}
     *     reason
     * @param {{ what?: string, detail?: string }} [said]  what refused it (the cache, by
     *     default; `spans`, `memory`) and what it found, in its words
     */
    constructor(name, length, reason, { what = 'cache', detail } = {}){
        super(`${what}: no room for ${name}, ${length} bytes: ${NO_ROOM_SAID[reason]}`
            + `${detail !== undefined ? ` (${detail})` : reason === 'held'
                ? ' (the pages\' holders: `pages.holders()`)' : ''}`);
        this.name = 'NoRoom';
        this.reason = reason;
    }
}

/** The reason a `NoRoom` gives for each refusal of `pages.withRoom` (`RoomRefused`). */
const ROOM_REFUSED_AS = /** @type {const} */ ({ none: 'nothing', 'cannot-wait': 'cannot-wait',
    'timed-out': 'held', short: 'nothing', pinned: 'nothing', apart: 'nothing' });

/** What a `NoRoom` says of each reason. */
const NO_ROOM_SAID = {
    large: 'larger than the budget ever holds',
    record: 'the index has no record left for its name',
    disk: 'the disk refused a body that could leave only through it',
    nothing: 'nothing that could leave by itself makes room (held memory, only copies with no'
        + ' disk, the budget others\' takes hold)',
    busy: 'the bodies that would make room are read, written or moved: by this thread alone,'
        + ` which no wait of its own lets go of, or by others past ${URGENT_MS} ms`,
    'not-ready': 'a body that would make room goes only to the disk, and the keeper\'s first'
        + ' pack is not open yet; await `keeper.ready()`, or reserve from another thread than'
        + ' the keeper\'s, whose loop the open ends on',
    held: `the memory's room is held by others' takes, none given back for ${URGENT_MS} ms`,
    'cannot-wait': 'the bodies that would make room are busy, and this thread may not wait for'
        + ' them (a page\'s own thread, or memory not shared); reserve from a worker',
    pieces: 'no free block holds it: the room left is in smaller pieces',
    after: 'the room right after it is held, and a place grows only in place',
};

/**
 * The holds of this thread's readers of each keeper, by the keeper's number
 * (`H_KEEPER`): one count every reader of the same keeper on this thread moves
 * as its holds move (`held`), read by a busy refusal's decision (`waits`) - the
 * holds of a thread that waits are let go of by no wait of its, whichever of
 * its readers holds them. By the number in the keeper's words, not the memory
 * object: readers opened on two copies of `shared` posted apart are of one
 * keeper, and count as one. A keeper's count goes with its last reader's close
 * (`readers`).
 *
 * @type {Map<number, { holds: number, readers: number }>}
 */
const threadHolds = new Map();

/**
 * This thread's count of holds in the keeper numbered `keeper`, counting one
 * reader more of it (`leaveHolds` at its close).
 *
 * @param {number} keeper @returns {{ holds: number, readers: number }}
 */
const joinHolds = keeper=>{
    let count = threadHolds.get(keeper);
    if (count === undefined)
    {
        count = { holds: 0, readers: 0 };
        threadHolds.set(keeper, count);
    }
    count.readers++;
    return count;
};

/**
 * A reader of the keeper numbered `keeper` closed: its holds, `heldHere`, out
 * of the thread's count, and the count gone with the keeper's last reader here.
 *
 * @param {number} keeper @param {number} heldHere
 */
const leaveHolds = (keeper, heldHere)=>{
    const count = /** @type {{ holds: number, readers: number }} */ (threadHolds.get(keeper));
    count.holds -= heldHere;
    if (--count.readers === 0)
    {
        threadHolds.delete(keeper);
    }
};

/** How many times `keep` brings a body back that left again before it was entered. */
const KEEP_TRIES = 8;

/** What a read of a hot body came to. */
const DONE = 0;
/** The body is cold: on the disk, not in a segment. */
const NOT_HERE_COLD = 1;
/** The body is in no state to be read (written, retired, gone). */
const NOT_HOT = 2;
/** The keeper is moving the body: it is there, hot or cold once the move is over. */
const MOVED_NOW = 3;
/** The record is not the name's any more: it went back for another name. */
const STALE = 4;

/**
 * Names in each of the two generations a reader remembers the records of: half a megabyte for
 * both. As many read round and round are all remembered; past that each read looks its name up,
 * four times what a remembered one costs, so it is more than a program reads so at once.
 */
const KNOWN_MOST = 1024;

/**
 * What a reader remembers of a name it found: its record, where the name
 * lies and the names' epoch it lay there in, which a record is checked
 * against once inside.
 *
 * `view`: what its body was last read through, handed again while the body lies there.
 *
 * @typedef {{ id: number, nameAt: number, epoch: number, view: Uint8Array | undefined }} Found
 */

/** Entries of ended reservations a reader keeps by name, at most (`writing`). */
const ENDED_MOST = 1 << 12;

/** How a reservation ended (`finish`). */
const LATE = 0;
const ENDED = 1;
const LEFT = 2;
/** A claim still its claimer's, or none (`claimLost`). */
const NOT_LOST = -1;
/** What `reserveRoom` came to: granted; refused; a claim here lost to a newer write, or late. */
const ROOM_GRANTED = 1;
const ROOM_REFUSED = 0;
const ROOM_SUPERSEDED = 2;
const ROOM_LATE = 3;

/**
 * `identity`: this thread's. Each record it holds past a call (a read held until
 * its promise settles, a keep) is written into its entries (`openKeeper({ readers })`),
 * so that when the thread is said gone (`identities.gone`) another takes it out of
 * them; none, a thread that ends holding a record keeps it hot for the run.
 * `pages`: the account of the memory the keeper takes its segments from (a run's,
 * `run.reader`), whose spaces of frames an urgent reserve asks for the pages the
 * memory refused it (`'held'`); none where the keeper's memory has no spaces.
 *
 * @param {{ shared: import('./shared.js').SharedIndex, keeper: KeeperCalls,
 *     identity?: import('./identity.js').Identity, pages?: import('./pages.js').Pages }}
 *     options
 */
export function createReader({ shared, keeper, identity, pages }){
    const index = viewIndex(shared);
    /** The long holds' entries: reads held until a promise settles, and keeps. */
    const entries = readerEntries(index, identity);
    const memory = shared.memory;
    /** The memory's bytes, as long as it was when last made (`reach`). */
    let memoryBytes = new Uint8Array(bufferTo(memory, 0));
    /** The view of the memory as far as `end` at least. @param {number} end */
    const reach = end=>{
        // Never the view this thread made before another grew the memory, nor
        // its buffer: its views would be cut at the old end (`viewReaching`).
        memoryBytes = viewReaching(memoryBytes, memory, end);
        return memoryBytes;
    };
    /**
     * The places of reservations made here and not committed yet, `PLACE_WORDS`
     * a slot: a slot taken for each, its index by name (`writing`), and given
     * back to `freeSlots` when the reservation ends. The first slot is where
     * the keeper answers (`GRANTED`), copied into a slot of its own only for a
     * reservation that outlives the call (`reserve`, `hold`): a `put` holds
     * none.
     */
    let places = new Int32Array(PLACE_WORDS * 8);
    /** Whether the reservation in each slot (by slot / `PLACE_WORDS`) is a hold (`held`): 1 or 0. */
    let writes = new Uint8Array(8);
    /** Slots given back, for the next reservation. @type {number[]} */
    const freeSlots = [];
    /** Slots ever used, the first included. */
    let slotsUsed = 1;
    /**
     * Reserved and not committed yet: each name's slot, -1 for a name whose
     * reservation ended. An entry is kept when its reservation ends, so that
     * the next reserve of the name changes it in place: a map that empties
     * makes its table again at each delete. Past `ENDED_MOST` ended entries
     * (its size less the slots in use) the map is made again of those still
     * reserved.
     *
     * @type {Map<string, number>}
     */
    let writing = new Map();
    const GRANTED = 0;
    /**
     * Where the keeper writes its answer: a record that never moves, copied
     * to `GRANTED` once the reserve is back. A reserve that waits on a link
     * may meet a call that reserves here too and outgrows `places`; an
     * answer written into the array it was asked with would land in the one
     * let go of.
     */
    const granted = new Int32Array(PLACE_WORDS);
    let unlendsRefused = 0;
    const counts = {
        hits: 0, misses: 0, cold: 0, moving: 0, raisedWaiting: 0, reserved: 0,
        // Names found in the index, not remembered.
        lookedUp: 0,
        refused: 0, abandoned: 0, late: 0, superseded: 0, kept: 0, unkept: 0, keepFailed: 0,
        held: 0, claimed: 0, making: 0, lent: 0, unlent: 0,
    };
    /** Closed (`close`): every call but `close` and `figures` refused from then on. */
    let closed = false;
    /** This thread's holds in this index, all its readers', and this reader's part of them. */
    const thread = joinHolds(index.keeper);
    let heldHere = 0;
    /**
     * This reader's holds moved by `by` (`ownHolds`), nothing once it is closed: its
     * close took its part out at once.
     *
     * @param {number} by
     */
    const held = by=>{
        if (!closed)
        {
            heldHere += by;
            thread.holds += by;
        }
    };
    /**
     * Throws where this reader is closed: a closed side of a Cellar primitive takes no
     * call, a look included, as a link's and a lending's do.
     */
    const usable = ()=>{
        if (closed)
        {
            throw new Error('cache: this reader is closed');
        }
    };
    /** Whose this reader's claims and reservations are (`R_OWNER`): its identity's, 0 for none. */
    const owner = identity?.id ?? 0;
    /**
     * The records kept here (`keep`) by name, an entry and an id a keep, the oldest first
     * from `head`: a reader in each, which keeps it hot until `unkeep`. A name written
     * anew while kept leads to a new record; the old one, retired, stays kept until let
     * go of. Let go of from the head, the list cut only once half of it is behind it:
     * many keeps of one name let go of in a row cost one each.
     *
     * @type {Map<string, { head: number, list: number[] }>}
     */
    const keeping = new Map();

    /**
     * Names this reader found (`Found`). Asked first, it spares a hit the
     * hash and the walk over the shared index. A record no name leads to goes
     * back to the keeper for another name, so what is remembered is checked
     * once inside (`holds`): a record that is not the name's, or one the name
     * left (neither hot, cold nor moving), sends the name to the index again.
     *
     * Two generations: a name met goes to the younger, and once that is full it is the older,
     * whose names not met since are forgotten. So the names read lately stay, however many are
     * read once beside them.
     *
     * @type {Map<string, Found>}
     */
    let younger = new Map();
    /** @type {Map<string, Found>} */
    let older = new Map();
    /** @param {string} name @param {Found} found */
    const remember = (name, found)=>{
        if (younger.size >= KNOWN_MOST)
        {
            const forgotten = older;
            older = younger;
            forgotten.clear();
            younger = forgotten;
        }
        younger.set(name, found);
    };
    /** `name` as remembered, or undefined. @param {string} name */
    const recall = name=>{
        const found = younger.get(name);
        return found !== undefined ? found : recallOlder(name);
    };
    /** Apart, so that a name of the younger costs one look. @param {string} name */
    const recallOlder = name=>{
        const found = older.get(name);
        if (found !== undefined)
        {
            older.delete(name);
            remember(name, found);
        }
        return found;
    };
    /** @param {string} name */
    const forget = name=>{
        younger.delete(name);
        older.delete(name);
    };

    /**
     * `name` looked up in the index and remembered, or undefined.
     *
     * @param {string} name @returns {Found | undefined}
     */
    const lookUp = name=>{
        let epoch = index.epoch();
        let id = index.find(name);
        // The keeper packing the names meanwhile: looked up again once it
        // is done, which it is in the time of a copy of them.
        while ((epoch & 1) !== 0 || index.epoch() !== epoch)
        {
            epoch = index.epoch();
            id = index.find(name);
        }
        if (id < 0)
        {
            return undefined;
        }
        const found = { id, nameAt: index.matched(), epoch, view: undefined };
        forget(name);
        remember(name, found);
        counts.lookedUp++;
        return found;
    };

    /** What the last `readHot` read, when it answered DONE. @type {any} */
    let readValue;

    /**
     * The view last reserved: what is written is most often read next, through the same one.
     *
     * @type {Uint8Array | undefined}
     */
    let written;
    /**
     * Whether `view` is of `length` bytes at `offset` still: a view a memory of one thread's
     * detached has no length.
     *
     * @param {Uint8Array} view @param {number} offset @param {number} length
     */
    const lies = (view, offset, length)=>view.byteOffset === offset && view.length === length;

    /**
     * The view of the body of `found`, `length` bytes at `offset` of the memory: the one it was
     * last read through while it lies there, so that a body read item by item (a glyph, a table
     * entry) makes no garbage a read.
     *
     * @param {Found} found @param {number} offset @param {number} length
     */
    const viewOf = (found, offset, length)=>{
        const { view } = found;
        if (view !== undefined && lies(view, offset, length))
        {
            return view;
        }
        const made = written !== undefined && lies(written, offset, length) ? written
            : bytesKept(memory, offset, length);
        if (buffersOf(memory) !== buffersSeen)
        {
            letGoViews();
        }
        found.view = made;
        return made;
    };
    /** The buffers of the memory there had been as the views were last let go of. */
    let buffersSeen = buffersOf(memory);
    let endSeen = keptEnd(memory);
    /**
     * The views remembered past the last buffer kept for all let go of, the memory having grown:
     * each made while it grew held the buffer of its moment for as long as its name was known,
     * and none is read more often than it is worth making again.
     */
    const letGoViews = ()=>{
        buffersSeen = buffersOf(memory);
        // As far as was kept when those since were made.
        const end = endSeen;
        endSeen = keptEnd(memory);
        for (const names of [younger, older])
        {
            for (const found of names.values())
            {
                if (found.view !== undefined && found.view.byteOffset + found.view.length > end)
                {
                    found.view = undefined;
                }
            }
        }
        written = undefined;
    };

    /**
     * Reads the body of the name `found`, `length` units long, inside `read`,
     * where it is hot here: DONE with the value in `readValue`, or why not. A
     * hit makes no object of its own.
     *
     * @param {Found} found @param {number} length @param {(body: Uint8Array) => any} read
     * @returns {number} DONE, NOT_HERE_COLD, MOVED_NOW, NOT_HOT or STALE
     */
    const readHot = (found, length, read)=>{
        let id = found.id;
        if (!index.enter(id))
        {
            // The state first, then whose it is: a record taken for another
            // name since had that name written before its state.
            const state = index.state(id);
            if (!index.holds(id, found.nameAt, length, found.epoch))
            {
                return STALE;
            }
            return state === COLD ? NOT_HERE_COLD : state === MOVING ? MOVED_NOW : NOT_HOT;
        }
        held(1);
        try
        {
            if (!index.holds(id, found.nameAt, length, found.epoch))
            {
                return STALE;
            }
            const words = index.words;
            const base = index.at(id);
            readValue = read(viewOf(found, wordPlace(words[base + R_OFFSET]),
                words[base + R_LENGTH]));
            index.stamp(id);
            if (typeof readValue?.then === 'function')
            {
                readValue = holdUntil(id, readValue);
                id = -1;
            }
            return DONE;
        }
        finally {
            held(-1);
            if (id >= 0)
            {
                index.leave(id);
            }
        }
    };
    /**
     * The holds of this thread the keeper counts as keeping room busy
     * (`busyHolds`), every reader of it in this index: a read inside its
     * callback, held until its promise settles, or kept, and a reservation not
     * committed (memory held is none: it never leaves). A busy refusal whose
     * holds are all these can pass by no wait of this thread's.
     */
    const ownHolds = ()=>thread.holds;

    /**
     * The reads that returned a promise and have not settled: when each
     * began, by a token of its own, the oldest first (a map keeps the order
     * entries came in).
     *
     * @type {Map<object, number>}
     */
    const holds = new Map();

    /**
     * Record `id`, entered by a read that answered a promise, left once the
     * promise settles, however long that is: a read that awaits (a check of
     * a signature, a build) up to an object that reads its body for its
     * whole life. A limit in time would take a body from a reader that was
     * only slow; one never settled shows instead, in `figures().holding` and
     * `oldestHoldMs`, as a pin never let go of does.
     *
     * Its entry is taken first (`entered.js`), so a thread said gone while
     * it holds is taken out of it; one refused throws, and the read's caller
     * leaves the record.
     *
     * @param {number} id @param {PromiseLike<any>} pending
     */
    const holdUntil = (id, pending)=>{
        const entry = entries.adopt(id);
        const hold = {};
        holds.set(hold, performance.now());
        counts.held++;
        held(1);
        const done = ()=>{
            holds.delete(hold);
            held(-1);
            entries.leave(entry, id);
        };
        return Promise.resolve(pending).then(value=>{
            done();
            return value;
        }, error=>{
            done();
            throw error;
        });
    };

    /**
     * Where the name `found`, `length` units long, is: hot, cold (a body the
     * keeper is moving counts as cold: there, but not read in place now), or
     * undefined where the record says nothing of it any more.
     *
     * @param {Found} found @param {number} length
     */
    const whereIs = (found, length)=>{
        const id = found.id;
        const state = index.state(id);
        if (!index.holds(id, found.nameAt, length, found.epoch))
        {
            return undefined;
        }
        return state === HOT ? 'hot' : state === COLD || state === MOVING ? 'cold' : undefined;
    };

    /**
     * Record `id`'s name where it begins with `prefix` and the record holds a
     * body committed (hot, cold or moved), else null; read at names' epoch
     * `epoch`. Its place in the names and its length are read between two
     * loads of the state, each committed, and checked again after its units:
     * a record reused for another name meanwhile has its name elsewhere (a
     * name is written once in an epoch), so no other name's units are taken
     * for it, nor a name whose body is not committed yet.
     *
     * A count supplies a suffix and the name range's end at the start of
     * the walk. It needs only the matching length, never a string.
     *
     * @param {number} id @param {string} prefix @param {number} epoch
     * @param {string} [suffix] @param {number} [end]
     */
    const committedName = (id, prefix, epoch, suffix, end = Infinity)=>{
        if (!committed(index.state(id)))
        {
            return null;
        }
        const words = index.cover(id);
        const nameAt = words[index.at(id) + R_NAME];
        const length = words[index.at(id) + R_NAME_LENGTH];
        if (nameAt < 0 || length < prefix.length || nameAt + length > end
            || (suffix !== undefined && length < suffix.length) || !committed(index.state(id)))
        {
            return null;
        }
        // Read again: one moved since is not this name's place, which `holds` finds.
        const from = 2 * index.nameAt(id);
        if (from < 0)
        {
            return null;
        }
        const bytes = reach(from + 2 * length);
        for (let i = 0; i < prefix.length; i++)
        {
            if ((bytes[from + 2 * i] | bytes[from + 2 * i + 1] << 8) !== prefix.charCodeAt(i))
            {
                return null;
            }
        }
        if (suffix !== undefined)
        {
            const start = from + 2 * (length - suffix.length);
            for (let i = 0; i < suffix.length; i++)
            {
                const at = start + 2 * i;
                if ((bytes[at] | bytes[at + 1] << 8) !== suffix.charCodeAt(i))
                {
                    return null;
                }
            }
            return index.holds(id, nameAt, length, epoch) ? length : null;
        }
        const name = readUnits(bytes, from, length, true);
        return index.holds(id, nameAt, length, epoch) ? name : null;
    };
    /** @param {number} state */
    const committed = state=>state === HOT || state === COLD || state === MOVING;

    /**
     * Whether the place in `slot` is still a reservation its writer may write
     * into: the keeper takes back one held past `abandonAfterMs`, and its room
     * may be another body's by now (a place granted ahead and handed over late).
     *
     * @param {number} slot
     */
    const stillReserved = slot=>{
        const id = places[slot + P_ID];
        const mark = places[slot + P_MARK];
        const word = Atomics.load(index.cover(id), index.at(id) + R_STATE);
        // A place granted is room, never a claim.
        return word === stateWord(WRITING, mark) || word === stateWord(RETIRED_WRITING, mark);
    };
    /**
     * The state word of the reservation in `slot` while it is its writer's: a
     * claim, which has no room (`P_SEGMENT` -1), or room being written.
     *
     * @param {number} slot
     */
    const reservedWord = slot=>stateWord(places[slot + P_SEGMENT] < 0 ? CLAIMED : WRITING,
        places[slot + P_MARK]);

    /**
     * Ends the reservation in `slot` with its state word `word` (a body
     * published, entered once; or gone, for an abandon): `ENDED`, or `LEFT`
     * where the name was written anew meanwhile and the newer write is the
     * name's, the record retired and only its writer let out of it; `LATE`
     * where the keeper took it back, its writer too late. `mine`: its word while
     * it is its writer's, a publish's room's said by the caller.
     *
     * @param {number} slot @param {number} word @param {number} [mine]
     */
    const finish = (slot, word, mine = reservedWord(slot))=>{
        const id = places[slot + P_ID];
        const words = index.cover(id);
        const at = index.at(id) + R_STATE;
        if (Atomics.compareExchange(words, at, mine, word) === mine)
        {
            return ENDED;
        }
        const retired = stateWord(RETIRED_WRITING, places[slot + P_MARK]);
        if (Atomics.compareExchange(words, at, retired, stateWord(RETIRED)) === retired)
        {
            // Retired with no one in it: its room is let go of now.
            index.letGoOf(id);
            counts.superseded++;
            return LEFT;
        }
        counts.late++;
        return LATE;
    };

    /**
     * A reservation given up without a body: its room the keeper's again at
     * its next reserve, told so by the count of those let go (`H_LET_GO`),
     * which moves after the record is gone, so a keeper that sees it moved
     * finds the record gone.
     *
     * @param {number} slot
     */
    const letGo = slot=>{
        counts.abandoned++;
        lift(slot);
    };
    /**
     * The reservation or claim in `slot` ended with no body: its room the
     * keeper's again, and a wait on the name told its making ended.
     *
     * @param {number} slot
     */
    const lift = slot=>{
        const id = places[slot + P_ID];
        const ended = finish(slot, stateWord(GONE));
        if (ended === ENDED)
        {
            index.letGoOf(id);
            index.committed();
        }
        return ended;
    };

    /**
     * The body written at the place in `slot` made readable: false where it
     * came too late, the reservation taken back. Stamped before it is published,
     * while it is still its writer's: a record published can be taken back at
     * once and given to the next reservation, whose age a stamp landing after
     * would set. A stamp landing in a record taken back meanwhile (its writer
     * past `abandonAfterMs`, its owner gone) gives the reservation made there
     * since the same age, near enough: the keeper's clock read now. Published
     * with no reader in it, in one exchange.
     *
     * @param {number} slot @returns {boolean}
     */
    const publish = slot=>{
        const id = places[slot + P_ID];
        const words = index.cover(id);
        const header = index.header;
        // The keeper's clock read plain: a stamp is an age, and a tick it stored a
        // moment ago or now is the same age.
        words[index.at(id) + R_TICK] = header[H_TICK];
        const ended = finish(slot, stateWord(HOT), stateWord(WRITING, places[slot + P_MARK]));
        // The commit word moved only where a wait is counted: one ordered load where
        // none is, here, with no call (`committed` loads it again).
        if (ended === ENDED && Atomics.load(header, H_COMMIT_SLEEPS) !== 0)
        {
            index.committed();
        }
        return ended !== LATE;
    };

    /**
     * Room for `name`'s body from the keeper, an earlier reservation of the
     * name here let go of first: `ROOM_GRANTED` with the place in `GRANTED`, or
     * why not, counted (`ROOM_REFUSED`, a claim here lost: `ROOM_SUPERSEDED`,
     * `ROOM_LATE`).
     *
     * @param {string} name @param {number} length @param {number} flags
     * @returns {number}
     */
    const reserveRoom = (name, length, flags, urgent = false)=>{
        // A request that is none changes nothing: the reservation it would replace stays.
        checkReserve(length, flags);
        // The name's slot here looked up once: a writer that claims nothing pays the
        // one lookup a reserve always made.
        const slot = writing.get(name);
        const claim = slot === undefined || slot < 0 ? -1 : slotBefore(name, slot);
        if (claim < -1)
        {
            return claim === -2 - LEFT ? ROOM_SUPERSEDED : ROOM_LATE;
        }
        if (!ask(name, length, flags) && !(urgent && reservedAgain(name, length, flags)))
        {
            return refusedHere();
        }
        if (claim >= 0)
        {
            claimPlaced(name, claim);
        }
        places.set(granted, GRANTED);
        if (!stillReserved(GRANTED))
        {
            // Taken back before a byte was written: nothing to give back.
            counts.late++;
            return ROOM_LATE;
        }
        counts.reserved++;
        return ROOM_GRANTED;
    };

    /**
     * What `name`'s slot here before a reserve comes to - functions of their own, off
     * the path of a writer that holds none, so that path stays small enough for the
     * engine to inline it: a reservation not committed replaced (-1); a claim kept until
     * its body is placed in its record, so the name is never left unclaimed between (its
     * slot); a claim lost meanwhile (-2 less `LEFT` or `LATE`).
     *
     * @param {string} name @param {number} slot
     */
    const slotBefore = (name, slot)=>{
        if (places[slot + P_SEGMENT] >= 0)
        {
            counts.abandoned++;
            lift(slot);
            endSlot(name, slot);
            return -1;
        }
        const lost = claimLostAt(name, slot);
        return lost === NOT_LOST ? slot : -2 - lost;
    };
    /**
     * The claim in `slot` ended by its reservation: placed in its record, or the name
     * written anew where another's write overtook it, the claim retired let go of here.
     *
     * @param {string} name @param {number} claim
     */
    const claimPlaced = (name, claim)=>{
        if (places[claim + P_ID] !== granted[P_ID])
        {
            lift(claim);
        }
        endSlot(name, claim);
    };
    /** A reserve refused before anything moved, counted: a claim is still its claimer's. */
    const refusedHere = ()=>{
        counts.refused++;
        saidGoneHere();
        return ROOM_REFUSED;
    };

    /**
     * The keeper asked for room: true with the place in `granted`, false with
     * why in its record's word, negated (`REFUSED_*`), or 0 where it says nothing.
     *
     * @param {string} name @param {number} length @param {number} flags
     */
    const ask = (name, length, flags)=>{
        granted[P_ID] = 0;
        return keeper.reserve(name, length, flags, granted, owner);
    };

    /**
     * The keeper asked to bring `name`'s cold body back, blocking: true where it
     * answered (the body hot, or none to bring back: the caller looks again),
     * false where it says nothing of room (a disk that could not give it back,
     * counted by the keeper). Refused for room, it is asked again as an urgent
     * reserve is (`askedAgain`): a body that cannot come back throws `NoRoom`,
     * counted under `count`, never a miss that looks like no body.
     *
     * @param {string} name @param {'misses' | 'keepFailed'} count @param {number} [deadline]
     */
    const raised = (name, count, deadline)=>askRaise(name) || (granted[P_ID] < 0
        && askedAgain(name, lengthOf(name), ()=>askRaise(name) || granted[P_ID] === 0, count,
            deadline));
    /** @param {string} name */
    const askRaise = name=>{
        granted[P_ID] = 0;
        return keeper.raise(name, granted);
    };
    /** The length of `name`'s body as its record says, 0 where it has none. @param {string} name */
    const lengthOf = name=>{
        const found = lookUp(name);
        return found === undefined ? 0 : index.cover(found.id)[index.at(found.id) + R_LENGTH];
    };

    /**
     * An urgent reserve refused, asked again (`askedAgain`): a function of its own, so
     * a reserve that is not urgent makes no closure over its arguments.
     *
     * @param {string} name @param {number} length @param {number} flags
     */
    const reservedAgain = (name, length, flags)=>askedAgain(name, length,
        ()=>ask(name, length, flags), 'refused');

    /**
     * Whether a refusal for room (`why`, none where the keeper said nothing, in
     * `place`) may pass by waiting. Busy waits only where something not this
     * reader's keeps it so (`place[P_SEGMENT]`, the keeper's `busyHolds`: past
     * this reader's own holds, or -1, something that passes by itself): the
     * holds of a thread waiting are let go of by no wait. Not ready waits as
     * busy does, but not on the keeper's own thread: the pack opens on a turn of
     * its loop, which a wait never gives. Room held by others' takes comes back
     * as they give it: waited for as busy bodies are, never taken past the
     * account's limit.
     *
     * @param {typeof NO_ROOM_REASONS[number]} why @param {Int32Array} place
     */
    const waits = (why, place)=>why === undefined || why === 'held'
        || (why === 'busy' && (place[P_SEGMENT] < 0 || place[P_SEGMENT] > ownHolds()))
        || (why === 'not-ready' && !keeper.ownThread);

    /**
     * Room refused (an urgent reserve, a raise waited on): asked again by
     * `again` while the keeper says the bodies that would make room are busy,
     * `URGENT_MS` at most, the thread asleep on
     * the commit word between (serving meanwhile, as every wait does) until a
     * commit or the keeper's next tick - a reader's last leave moves no word,
     * so a body it lets go of is found by asking again a tick on, as the keeper
     * itself finds it (`fruitless`). True once granted; `NoRoom` where waiting
     * cannot help or the time ran out, counted under `count`.
     *
     * @param {string} name @param {number} length @param {() => boolean} again
     * @param {'refused' | 'misses' | 'keepFailed'} count
     * @param {number} [deadline]  one for all the tries of a call
     * @returns {true}
     */
    const askedAgain = (name, length, again, count, deadline = deadlineOf(URGENT_MS))=>{
        for (;;)
        {
            saidGoneHere();
            const why = granted[P_ID] < 0 ? NO_ROOM_REASONS[-granted[P_ID]] : undefined;
            // The memory's room held by others' takes, spaces of frames among them:
            // asked of them as a place is, the keeper asked again as they give - within
            // the wait's bound, past which a held refusal is said as below.
            if (why === 'held' && pages !== undefined && performance.now() < deadline)
            {
                if (fromSpaces(name, length, again, count, deadline))
                {
                    return true;
                }
                continue;
            }
            /** @type {ConstructorParameters<typeof NoRoom>[2] | null} */
            let reason = waits(why, granted) ? null : /** @type {NonNullable<typeof why>} */ (why);
            if (reason === null && (!isShared(index.header.buffer) || !mayBlock()))
            {
                reason = 'cannot-wait';
            }
            if (reason === null && performance.now() >= deadline)
            {
                reason = why === 'not-ready' || why === 'held' ? why : 'busy';
            }
            if (reason !== null)
            {
                counts[count]++;
                throw new NoRoom(name, length, reason);
            }
            if (waitUntil(index.header, H_COMMITS, H_COMMIT_SLEEPS, again,
                Math.min(deadline, performance.now() + 1), 'cache: an urgent reserve', 'a worker'))
            {
                return true;
            }
        }
    };

    /**
     * Room the memory refused the keeper (`'held'`), asked of the spaces of frames by
     * the one way a taker that is no space asks them (`pages.withRoom`): the pages of
     * the range it refused added to their demand, the keeper asked again at each ring
     * of the room bell, between its calls - so the put-outs a space's give makes
     * through this keeper are served by this wait's hook, never inside a reserve.
     * True once granted; false where the keeper refused for another reason, which
     * `askedAgain` looks at; `NoRoom` where the spaces gave none, its reason in
     * NoRoom's words and withRoom's in its detail, counted under `count`.
     *
     * @param {string} name @param {number} length @param {() => boolean} again
     * @param {'refused' | 'misses' | 'keepFailed'} count @param {number} deadline
     */
    const fromSpaces = (name, length, again, count, deadline)=>{
        const wanted = Math.max(1, Math.ceil(Math.abs(granted[P_SEGMENT]) / PAGE_BYTES));
        try
        {
            return /** @type {import('./pages.js').Pages} */ (pages).withRoom(wanted, askHeld,
                heldRefused, again, wanted, deadline);
        }
        catch (e){
            if (!(e instanceof RoomRefused))
            {
                throw e;
            }
            counts[count]++;
            throw new NoRoom(name, length, ROOM_REFUSED_AS[e.why], { detail: e.message });
        }
    };
    /**
     * `fromSpaces`'s take: true granted, null refused as held still (the spaces' pages
     * not given yet), false refused otherwise.
     *
     * @param {() => boolean} again
     */
    const askHeld = again=>{
        if (again())
        {
            return true;
        }
        if (granted[P_ID] !== -REFUSED_HELD)
        {
            return false;
        }
        // In ranges apart: no run of the pages is asked of the spaces.
        if (granted[P_SEGMENT] < 0)
        {
            /** @type {import('./pages.js').Pages} */ (pages).apart();
        }
        return null;
    };
    /** `fromSpaces`'s refusal, in withRoom's words. @param {unknown} again @param {number} wanted */
    const heldRefused = (again, wanted)=>`the memory refused the keeper ${wanted} pages`;

    /**
     * Throws `Fenced` where the keeper refused the last ask because this thread was
     * said gone before it was granted (`REFUSED_GONE`): nothing it asks is granted.
     */
    const saidGoneHere = ()=>{
        if (granted[P_ID] === -REFUSED_GONE)
        {
            identity?.check();
            throw new Error('cache: refused as said gone, and this thread is not');
        }
    };

    /**
     * The place just granted kept in a slot of its own under `name`, until
     * its reservation ends (`endOf`): a view of it to write into, handed again to a read of it
     * (`written`).
     *
     * @param {string} name @param {number} length @returns {Uint8Array}
     */
    const keep = (name, length)=>{
        const slot = slotOf(name);
        const offset = wordPlace(places[slot + P_OFFSET]);
        const last = younger.get(name)?.view;
        written = last !== undefined && lies(last, offset, length) ? last
            : bytesKept(memory, offset, length);
        return written;
    };
    /**
     * The place just granted kept in a slot of its own under `name`: its slot.
     *
     * @param {string} name
     */
    const slotOf = name=>{
        let slot = freeSlots.pop();
        if (slot === undefined)
        {
            slot = slotsUsed++ * PLACE_WORDS;
            if (slot + PLACE_WORDS > places.length)
            {
                const more = new Int32Array(places.length * 2);
                more.set(places);
                places = more;
                const wider = new Uint8Array(places.length / PLACE_WORDS);
                wider.set(writes);
                writes = wider;
            }
        }
        // A reservation of a body is a hold that keeps room busy; a claim, or memory
        // held, is none.
        const id = places[GRANTED + P_ID];
        const write = places[GRANTED + P_SEGMENT] >= 0
            && (index.cover(id)[index.at(id) + R_FLAGS] & F_HELD) === 0 ? 1 : 0;
        writes[slot / PLACE_WORDS] = write;
        held(write);
        places[slot + P_ID] = id;
        places[slot + P_SEGMENT] = places[GRANTED + P_SEGMENT];
        places[slot + P_OFFSET] = places[GRANTED + P_OFFSET];
        places[slot + P_MARK] = places[GRANTED + P_MARK];
        writing.set(name, slot);
        return slot;
    };
    /**
     * The slot of `name`'s claim here, -1 where it has none: a claim no longer
     * its claimer's (taken back, overtaken) let go of on the way.
     *
     * @param {string} name
     */
    const claimOf = name=>{
        if (claimLost(name) !== NOT_LOST)
        {
            return -1;
        }
        const slot = writing.get(name);
        return slot !== undefined && slot >= 0 && places[slot + P_SEGMENT] < 0 ? slot : -1;
    };
    /**
     * How `name`'s claim here was lost, let go of on the way: `LEFT` where a newer
     * write overtook it (a put that claimed nothing, a page put out), `LATE` where
     * it was taken back (its prefix released, `abandonAfterMs`) - counted
     * `superseded` and `late`, as a commit is; `NOT_LOST` where it is still its
     * claimer's, or it has none.
     *
     * @param {string} name
     */
    const claimLost = name=>{
        const slot = writing.get(name);
        return slot === undefined || slot < 0 || places[slot + P_SEGMENT] >= 0 ? NOT_LOST
            : claimLostAt(name, slot);
    };
    /** `claimLost` of the claim in `slot`. @param {string} name @param {number} slot */
    const claimLostAt = (name, slot)=>{
        const id = places[slot + P_ID];
        if (Atomics.load(index.cover(id), index.at(id) + R_STATE) === reservedWord(slot))
        {
            return NOT_LOST;
        }
        const ended = lift(slot);
        endSlot(name, slot);
        return ended;
    };

    /**
     * The slot of `name`'s reservation, taken off it and free for the next:
     * -1 where `name` is not reserved here. Valid until the next reservation.
     *
     * @param {string} name
     */
    const endOf = name=>{
        const slot = writing.get(name);
        if (slot === undefined || slot < 0)
        {
            return -1;
        }
        endSlot(name, slot);
        return slot;
    };
    /** `name`'s reservation in `slot` ended here. @param {string} name @param {number} slot */
    const endSlot = (name, slot)=>{
        held(-writes[slot / PLACE_WORDS]);
        writes[slot / PLACE_WORDS] = 0;
        writing.set(name, -1);
        freeSlots.push(slot);
        const active = slotsUsed - 1 - freeSlots.length;
        if (!closed && writing.size - active > ENDED_MOST)
        {
            if (active === 0)
            {
                writing.clear();
                return;
            }
            /** @type {Map<string, number>} */
            const live = new Map();
            writing.forEach((kept, key)=>{
                if (kept >= 0)
                {
                    live.set(key, kept);
                }
            });
            writing = live;
        }
    };

    /**
     * `name`'s record entered and kept: HOT where it was, COLD where it is
     * cold or moving (to be brought back), GONE where the name has no body.
     *
     * @param {string} name
     */
    const enterKept = name=>{
        forget(name);
        const found = lookUp(name);
        if (found === undefined)
        {
            return GONE;
        }
        const entry = entries.enter(found.id);
        if (entry >= 0)
        {
            if (index.holds(found.id, found.nameAt, name.length, found.epoch))
            {
                const kept = keeping.get(name);
                if (kept === undefined)
                {
                    keeping.set(name, { head: 0, list: [entry, found.id] });
                }
                else
                {
                    kept.list.push(entry, found.id);
                }
                held(1);
                return HOT;
            }
            entries.leave(entry, found.id);
            return COLD;
        }
        const state = index.state(found.id);
        return state === COLD || state === MOVING ? COLD : GONE;
    };
    /** What a keep came to, counted. @param {number} got */
    const keptAs = got=>{
        counts[got === HOT ? 'kept' : 'keepFailed']++;
        return got === HOT;
    };

    /**
     * Whether the identity `id` was said gone (fenced, or its place freed or
     * another's): never for an id of no place of this reader's identities.
     *
     * @param {number} id
     */
    const saidGone = id=>identity !== undefined && placeOfId(id) <= identity.identities.count
        && !identity.identities.live(id);

    /**
     * Whether another makes `name` now (`makingAt`), looked up afresh.
     *
     * @param {string} name
     */
    const making = name=>{
        forget(name);
        const found = lookUp(name);
        return found !== undefined && makingAt(found, name.length);
    };
    /**
     * The one wait for the end of `name`'s making, until `deadline`: on the index's commit
     * word, which a commit, a give-up, a take-back by the keeper and a gone's repair all
     * move, looked at again each time it moves. Whether the making ended - a claim or a
     * reservation no longer there - by the time it answers; `what` and `instead` say the
     * wait where the thread may not block.
     *
     * @param {string} name @param {number} deadline @param {string} what @param {string} instead
     */
    const madeBy = (name, deadline, what, instead)=>waitUntil(index.header, H_COMMITS,
        H_COMMIT_SLEEPS, ()=>!making(name), deadline, what, instead);
    /** `madeBy` on the event loop. @param {string} name @param {number} deadline */
    const madeByAsync = (name, deadline)=>waitUntilAsync(index.header, H_COMMITS,
        H_COMMIT_SLEEPS, ()=>!making(name), deadline);
    /**
     * `claim`'s wait for a name another makes, until `deadline`: woken by each commit,
     * claimed again once its making ended; `'making'` where the time ran out.
     *
     * @param {string} name @param {number} deadline
     * @returns {'hot' | 'cold' | 'claimed' | 'making'}
     */
    const claimMade = (name, deadline)=>{
        for (;;)
        {
            // cold loop: the wait for a name another makes, which sleeps
            if (!madeBy(name, deadline, 'cache: a claim\'s wait', '`claimAsync`'))
            {
                return 'making';
            }
            const got = claimNow(name);
            if (got !== 'making')
            {
                return got;
            }
        }
    };
    /**
     * Whether the record of the name `found`, `length` units long, is claimed or
     * reserved and not committed, by no identity said gone - one that is, is
     * taken back here, and the waits woken (a claim its keeper answered after
     * its claimer's gone, which no repair saw).
     *
     * @param {Found} found @param {number} length
     */
    const makingAt = (found, length)=>{
        const id = found.id;
        const view = index.cover(id);
        const base = index.at(id);
        const word = Atomics.load(view, base + R_STATE);
        const state = stateOf(word);
        if ((state !== CLAIMED && state !== WRITING) || (view[base + R_FLAGS] & F_HELD) !== 0
            || !index.holds(id, found.nameAt, length, found.epoch))
        {
            return false;
        }
        const whose = (view[base + R_FLAGS] & F_OWNED) !== 0 ? view[base + R_OWNER] : 0;
        if (whose !== 0 && whose !== owner && saidGone(whose) && index.takeBack(id, word))
        {
            index.committed();
            return false;
        }
        return true;
    };

    /**
     * `claim` at once: where `name` is (`look`), this reader's claim of it, or
     * another making it.
     *
     * @param {string} name @returns {'hot' | 'cold' | 'claimed' | 'making'}
     */
    const claimNow = name=>{
        if (identity === undefined)
        {
            throw new TypeError('cache: a claim is an identity\'s: open the reader with one'
                + ' (`createReader({ identity })`)');
        }
        identity.check();
        const askClaim = keeper.claim;
        if (askClaim === undefined)
        {
            throw new Error('cache: these keeper calls cannot claim a name (`claim`)');
        }
        for (;;)
        {
            const slot = writing.get(name);
            if (slot !== undefined && slot >= 0 && (places[slot + P_SEGMENT] >= 0
                || claimOf(name) >= 0))
            {
                // Its own claim or reservation: this reader makes it.
                return 'claimed';
            }
            // A body where this reader last found the name is answered as `look`
            // answers it, with no lookup: a hit costs what a look's does.
            const remembered = recall(name);
            const there = remembered === undefined ? undefined
                : whereIs(remembered, name.length);
            if (there !== undefined)
            {
                return there;
            }
            forget(name);
            const found = lookUp(name);
            if (found !== undefined)
            {
                const where = whereIs(found, name.length);
                if (where !== undefined)
                {
                    return where;
                }
                if (makingAt(found, name.length))
                {
                    counts.making++;
                    return 'making';
                }
            }
            granted[P_ID] = 0;
            if (askClaim(name, owner, granted))
            {
                places.set(granted, GRANTED);
                slotOf(name);
                counts.claimed++;
                return 'claimed';
            }
            const why = -granted[P_ID];
            if (why === REFUSED_RECORD)
            {
                throw new NoRoom(name, 0, 'record');
            }
            saidGoneHere();
            if (why !== REFUSED_MAKING && why !== REFUSED_THERE)
            {
                throw new Error(`cache: a claim of ${name} refused, ${why}`);
            }
            // Made or committed since this reader looked: looked at again.
        }
    };

    const self = {
        /**
         * The index this reader reads (`{ memory, root }`): what a holder of its holds
         * (`lend`) checks a reader against before it lets one go through it.
         */
        shared,
        /** Whether frames can still leave a hold through this opening. @internal */
        canUnlend: ()=>!closed,
        /** @internal Look up and raise outside the frames lock. @param {string} name */
        prepareLend(name){
            usable();
            checkName(name);
            const remembered = recall(name);
            if (remembered && whereIs(remembered, name.length) === 'hot')
            {
                return remembered;
            }
            // One time for all its tries.
            let until = 0;
            for (let tries = 0; tries < KEEP_TRIES; tries++)
            {
                const found = lookUp(name);
                if (found === undefined)
                {
                    break;
                }
                const state = index.state(found.id);
                if (state === HOT)
                {
                    return found;
                }
                if (!((state === COLD || state === MOVING)
                    && raised(name, 'misses', until ||= deadlineOf(URGENT_MS))))
                {
                    break;
                }
            }
            return null;
        },
        /** @internal The index and local figures for recoverable frame holds. */
        frameHolds: { index, lent: ()=>counts.lent++, unlent: ()=>counts.unlent++ },

        /**
         * Where `name`'s body is, without reading it. A body the keeper is
         * moving is cold here: there, but not to be read in place now.
         *
         * @param {string} name @returns {'hot' | 'cold' | null}
         */
        look(name){
            usable();
            checkName(name);
            const remembered = recall(name);
            if (remembered !== undefined)
            {
                const where = whereIs(remembered, name.length);
                if (where !== undefined)
                {
                    return where;
                }
                forget(name);
            }
            const found = lookUp(name);
            return found === undefined ? null : whereIs(found, name.length) ?? null;
        },

        /**
         * Waits, `timeoutMs` at most, until `name` has a body - hot, cold or being
         * moved: one a writer on any thread committed meanwhile (a block still on
         * its way when a source's `fill` answered `'later'`). True where it has, false
         * where the time ran out first. Looks, and where the name is not there sleeps
         * on the index's commit word until a commit moves it, then looks again: a
         * commit of another name costs a look. Blocks, serving meanwhile, on a thread
         * that may (`mayWait()`); `waitForAsync` is the same on the event loop.
         *
         * @param {string} name @param {number} timeoutMs
         */
        waitFor(name, timeoutMs){
            usable();
            checkName(name);
            return self.look(name) !== null || waitUntil(index.header, H_COMMITS,
                H_COMMIT_SLEEPS, ()=>self.look(name) !== null, deadlineOf(timeoutMs),
                'cache: a wait for a name', '`waitForAsync`');
        },

        /**
         * `waitFor` without blocking the thread: a promise of the same answer.
         *
         * @param {string} name @param {number} timeoutMs @returns {Promise<boolean>}
         */
        async waitForAsync(name, timeoutMs){
            usable();
            checkName(name);
            return self.look(name) !== null || waitUntilAsync(index.header, H_COMMITS,
                H_COMMIT_SLEEPS, ()=>self.look(name) !== null, deadlineOf(timeoutMs));
        },

        /**
         * Waits, `timeoutMs` at most, for the end of `name`'s making - a claim or a
         * reservation not committed yet, this reader's own included - and answers where
         * its making left it: `'hot'` or `'cold'` where it was committed, null where it
         * ended with no body (given up, taken back by the keeper, its maker said gone), at
         * once in either case; `'making'` where the time ran out first. A name no one makes
         * is answered at once by where it is (`look`). The one wait `claim` waits for a
         * making with (the index's commit word), with nothing claimed. Blocks, serving
         * meanwhile, where the thread may (`mayWait()`); `madeAsync` waits on the event loop.
         *
         * @param {string} name @param {number} timeoutMs
         * @returns {'hot' | 'cold' | 'making' | null}
         */
        made(name, timeoutMs){
            usable();
            checkName(name);
            checkTimeout(timeoutMs);
            return !making(name) || madeBy(name, deadlineOf(timeoutMs),
                'cache: a wait for a name\'s making', '`madeAsync`') ? self.look(name) : 'making';
        },

        /**
         * `made` with its wait on the event loop: a promise of the same answer.
         *
         * @param {string} name @param {number} timeoutMs
         * @returns {Promise<'hot' | 'cold' | 'making' | null>}
         */
        async madeAsync(name, timeoutMs){
            usable();
            checkName(name);
            checkTimeout(timeoutMs);
            return !making(name) || await madeByAsync(name, deadlineOf(timeoutMs))
                ? self.look(name) : 'making';
        },

        /**
         * A lookup that claims `name` for this reader where it has no body and no
         * one makes it, in the one step the keeper takes: `'hot'` or `'cold'` where
         * it has a body (as `look` says), `'claimed'` where it is this reader's to
         * make now - its `put` (or `reserve` and `commit`) lifts the claim, as
         * `abandon` does without a body - and `'making'` where another makes it (a
         * claim, or a reservation not committed yet): answered from the index,
         * with no call to the keeper. A claim has no length: the put gives it.
         * With `timeoutMs`, a name another makes is waited for, that long at most,
         * on the index's commit word as `waitFor` waits: `'hot'` or `'cold'` once it
         * is committed, `'claimed'` where its making ended with no body (its
         * claimer gave up or was said gone) and this reader claimed it, `'making'`
         * where the time ran out. A claim is its reader's identity's, needed here,
         * and lifted by the repair when that identity is said gone; one found held
         * by an identity said gone - its claim answered after its gone - is lifted
         * by the lookup that finds it. Blocks, serving meanwhile, where the thread
         * may (`mayWait()`); `claimAsync` waits on the event loop.
         *
         * @param {string} name @param {number} [timeoutMs]
         * @returns {'hot' | 'cold' | 'claimed' | 'making'}
         */
        claim(name, timeoutMs = 0){
            usable();
            checkName(name);
            checkTimeout(timeoutMs);
            const got = claimNow(name);
            // Its time read only where it waits: a hit reads no clock.
            return got === 'making' && timeoutMs > 0 ? claimMade(name, deadlineOf(timeoutMs))
                : got;
        },

        /**
         * `claim` with its wait on the event loop: a promise of the same answer.
         *
         * @param {string} name @param {number} [timeoutMs]
         * @returns {Promise<'hot' | 'cold' | 'claimed' | 'making'>}
         */
        async claimAsync(name, timeoutMs = 0){
            usable();
            checkName(name);
            const deadline = deadlineOf(timeoutMs);
            for (;;)
            {
                const got = claimNow(name);
                // cold loop: as in `claim`
                if (got !== 'making' || !(timeoutMs > 0) || !await madeByAsync(name, deadline))
                {
                    return got;
                }
            }
        },

        /**
         * Calls `read` with `name`'s body and answers what it returned. A
         * `read` that returns a promise holds the body where it lies until the
         * promise settles, with no limit in time (`figures().holding`), and
         * `with` answers a promise of what it settled to. With
         * `wait`, a cold body, or one the keeper is moving, is brought back or
         * waited for first; where the keeper has no room for it, `NoRoom` says
         * why (`raised`), never a miss. A miss answers `undefined` and, for a cold or
         * moving body without `wait`, asks for it to be brought back for later.
         *
         * @template T
         * @param {string} name @param {(body: Uint8Array) => T} read
         * @param {{ wait?: boolean }} [options]
         * @returns {T | undefined}
         */
        with(name, read, options){
            usable();
            checkName(name);
            let found = recall(name);
            let got = NOT_HOT;
            if (found !== undefined)
            {
                got = readHot(found, name.length, read);
                if (got === NOT_HOT || got === STALE)
                {
                    // Not the name's record any more, or a record the name
                    // left: the index says which is its now.
                    forget(name);
                    found = undefined;
                }
            }
            if (found === undefined)
            {
                found = lookUp(name);
                if (found === undefined)
                {
                    counts.misses++;
                    return undefined;
                }
                got = readHot(found, name.length, read);
            }
            const wait = options !== undefined && options.wait;
            // The keeper answers once whatever it was doing is done: a body it
            // was moving is hot or cold by then, and a cold one brought back.
            if ((got === NOT_HERE_COLD || got === MOVED_NOW) && wait
                && raised(name, 'misses'))
            {
                counts.raisedWaiting++;
                forget(name);
                found = lookUp(name);
                got = found === undefined ? NOT_HOT : readHot(found, name.length, read);
            }
            if (got === DONE)
            {
                counts.hits++;
                const value = readValue;
                readValue = undefined;
                return value;
            }
            counts.misses++;
            if (got === NOT_HERE_COLD || got === MOVED_NOW)
            {
                counts[got === NOT_HERE_COLD ? 'cold' : 'moving']++;
                if (!wait)
                {
                    keeper.raiseLater(name);
                }
            }
            else if (got === STALE)
            {
                forget(name);
            }
            return undefined;
        },

        /**
         * Room for `name`'s body: a view to write it into, or null where the
         * keeper has none, or where the claim of it here was lost (as `put`
         * says). The body is not seen by anyone until `commit`.
         * `flags`: what the body asks for (`reserveFlags`), none by default.
         * `urgent`: room that must be had - where the keeper's eviction found
         * none because the bodies that would make it are busy, asked again
         * until they are not, `URGENT_MS` at most, on a thread that may wait;
         * never null, `NoRoom` saying why where it cannot be had.
         *
         * @param {string} name @param {number} length @param {number} [flags]
         * @param {{ urgent?: boolean }} [options]
         */
        reserve(name, length, flags = 0, options){
            usable();
            checkName(name);
            if ((flags & F_HELD) !== 0)
            {
                throw new RangeError('cache: a body is reserved, memory held (`hold`)');
            }
            // Null too where a claim here was lost meanwhile: the name is a newer write's.
            return reserveRoom(name, length, flags, options?.urgent === true) === ROOM_GRANTED
                ? keep(name, length) : null;
        },

        /**
         * Memory of `length` bytes held under `name`: a view this reader
         * writes and reads in place for as long as it holds it, which the
         * keeper never takes back, cools or moves, and no one reads through
         * `with`: memory, not a body. Counted under its name and in the
         * keeper's budget like any body; never on the disk. Let go of with
         * `abandon`, its room the keeper's again at its next reserve. Null
         * where there is no room, or where the room is in a segment this
         * reader cannot write.
         *
         * `urgent` as `reserve`'s.
         *
         * `zero`: every byte of it zero. Only pages somebody had before are cleared: one that
         * nobody did costs the process no memory till it is written, where a `fill(0)` of the
         * view costs all of it.
         *
         * @param {string} name @param {number} length
         * @param {{ urgent?: boolean, zero?: boolean }} [options]
         * @returns {Uint8Array | null}
         */
        hold(name, length, options){
            usable();
            checkName(name);
            const flags = F_NO_DISK | F_HELD | (options?.zero === true ? F_ZERO : 0);
            return reserveRoom(name, length, flags, options?.urgent === true)
                === ROOM_GRANTED ? keep(name, length) : null;
        },

        /**
         * Makes the body written into `reserve`'s view readable: true where
         * the writer was in time, false where the keeper took the reservation
         * back (its writer gone, or `abandonAfterMs`). True as well where a
         * newer write of the name overtook it (`superseded`): the name is the
         * newer's, and a writer that tried again would write over it.
         *
         * @param {string} name @returns {boolean}
         */
        commit(name){
            usable();
            // The name's slot looked up once, as a commit always did.
            const slot = writing.get(name);
            if (slot !== undefined && slot >= 0 && places[slot + P_SEGMENT] < 0
                && claimLostAt(name, slot) === NOT_LOST)
            {
                throw new Error(`cache: ${name} is claimed here, not reserved: its body is put or`
                    + ' reserved first');
            }
            if (slot === undefined || slot < 0 || places[slot + P_SEGMENT] < 0)
            {
                throw new Error(`cache: ${name} was not reserved here`);
            }
            endSlot(name, slot);
            return publish(slot);
        },

        /**
         * Lets go of a reservation without a body (a writer that failed):
         * the name is left with none, as `reserve` took its body before away,
         * and the room goes back to the keeper at its next reserve. Nothing
         * where `name` is not reserved here.
         *
         * @param {string} name
         */
        abandon(name){
            usable();
            const slot = endOf(name);
            if (slot >= 0)
            {
                letGo(slot);
            }
        },

        /**
         * `reserve`, a copy of `bytes`, `commit`: false where there was no
         * room, or the commit came too late. A name claimed here (`claim`) whose
         * claim a newer write overtook meanwhile (a put that claimed nothing, a page
         * put out) is not written: true, the newer write the name's, counted
         * `superseded`, as a commit overtaken is; one whose claim was taken back is
         * too late: false, counted `late`.
         *
         * @param {string} name @param {Uint8Array} bytes @param {number} [flags]  as `reserve`'s
         * @param {{ urgent?: boolean }} [options]  as `reserve`'s
         */
        put(name, bytes, flags = 0, options){
            usable();
            checkName(name);
            if ((flags & F_HELD) !== 0)
            {
                throw new RangeError('cache: a body is put, memory held (`hold`)');
            }
            // The bytes as long as they are now, which is what is copied.
            const taken = bytesOf(bytes, 'cache');
            // `reserve` and `commit` without a slot or a view: a put holds
            // its reservation only for the copy. A claim here a newer write overtook:
            // that write is the name's, and this put true, as a commit a newer write
            // overtook is; one taken back: too late, false.
            const room = reserveRoom(name, taken.length, flags, options?.urgent === true);
            if (room !== ROOM_GRANTED)
            {
                return room === ROOM_SUPERSEDED;
            }
            try
            {
                const at = wordPlace(places[GRANTED + P_OFFSET]);
                reach(at + taken.length).set(taken, at);
            }
            catch (e){
                letGo(GRANTED);
                throw e;
            }
            return publish(GRANTED);
        },

        /**
         * Takes `name`'s body away, on the disk too. One being read now is
         * found by no reader from now on, and its room goes when its last
         * reader leaves.
         *
         * @param {string} name
         */
        drop(name){
            usable();
            checkName(name);
            keeper.drop(name);
        },

        /**
         * The names of the bodies under `prefix` (a literal prefix, unit for
         * unit, as `dropPrefix`'s): every name with a body committed - hot,
         * cold or being moved, the bodies `look` finds - read from the index
         * in place, with no word to the keeper. A walk of every record the
         * index counts, in no order: records are reused, and the table is by
         * hash, so no order of names is there to cut it short. Not a snapshot:
         * each name had its body when its record was read, and a name committed
         * or dropped during the walk may be in it or not; a name is in it once.
         * Walked again from the start where the keeper packed the names meanwhile.
         *
         * @param {string} prefix
         * @returns {string[]}
         */
        names(prefix){
            usable();
            checkName(prefix);
            for (;;)
            {
                const epoch = index.epoch();
                if ((epoch & 1) !== 0)
                {
                    continue;
                }
                /** @type {Set<string>} */
                const found = new Set();
                const count = Atomics.load(index.header, H_COUNT);
                for (let id = 0; id < count; id++)
                {
                    const name = committedName(id, prefix, epoch);
                    if (typeof name === 'string')
                    {
                        found.add(name);
                    }
                }
                if (index.epoch() === epoch)
                {
                    return [...found];
                }
            }
        },

        /**
         * Count committed names without materialising them. A replacement
         * keeps its table slot. A dropped name inserted again can change
         * slots, but its new units lie past the original end. Only the empty
         * name consumes no units: count it at most once.
         *
         * @param {string} prefix @param {string} [suffix]
         */
        countNames(prefix, suffix = ''){
            usable();
            checkName(prefix);
            checkName(suffix);
            const header = index.header;
            for (;;)
            {
                const epoch = index.epoch();
                if ((epoch & 1) !== 0)
                {
                    continue;
                }
                const generation = Atomics.load(header, H_TABLE_GENERATION);
                const table = index.table();
                const end = Atomics.load(header, H_NAMES);
                let records = Atomics.load(header, H_COUNT);
                let count = 0;
                let empty = false;
                for (let slot = 0; slot < table.length; slot++)
                {
                    // A table given back can hold arbitrary words. A recycled
                    // record must still be the one this slot leads to.
                    const entry = Atomics.load(table, slot);
                    if (entry > records)
                    {
                        // A replacement may have just grown the record table.
                        records = Atomics.load(header, H_COUNT);
                    }
                    if (entry <= 0 || entry > records)
                    {
                        continue;
                    }
                    const length = committedName(entry - 1, prefix, epoch, suffix, end);
                    if (length === null || Atomics.load(table, slot) !== entry)
                    {
                        continue;
                    }
                    if (length === 0)
                    {
                        empty = true;
                    }
                    else
                    {
                        count++;
                    }
                }
                if (Atomics.load(header, H_TABLE_GENERATION) === generation
                    && index.epoch() === epoch)
                {
                    return count + Number(empty);
                }
            }
        },

        /**
         * Takes away every body whose name begins with `prefix`, whoever put
         * it, in memory and on the disk (`Keeper.release`): each goes as a
         * `drop` of it would, and a reservation under it not committed is
         * taken back, its commit failing. Answers how many bodies there were
         * and their bytes, and of them how many are still read (`waiting`):
         * found by no reader, they go when their last reader leaves.
         *
         * @param {string} prefix
         * @returns {{ bodies: number, bytes: number, waiting: number }}
         */
        dropPrefix(prefix){
            usable();
            checkName(prefix);
            if (keeper.release === undefined)
            {
                throw new Error('cache: these keeper calls cannot drop by a prefix (`release`)');
            }
            return keeper.release(prefix);
        },

        /**
         * The owner's word that `name`'s body will not be needed soon: cold now
         * (`Keeper.coolNow`). False, and counted by the keeper, where it is read,
         * written or kept now.
         *
         * @param {string} name
         */
        coolNow(name){
            usable();
            checkName(name);
            if (keeper.coolNow === undefined)
            {
                throw new Error('cache: these keeper calls cannot cool a body now (`coolNow`)');
            }
            return keeper.coolNow(name);
        },

        /**
         * Brings `name`'s body back where it is cold and keeps it hot, in place,
         * until `unkeep`: a body read many times in a row. Blocks while it is
         * brought back. The pin is a reader in the body's record, in the shared
         * index: the keeper neither cools nor moves it meanwhile, and a pin never
         * let go of shows in `figures().keeping` here and in the keeper's
         * `entered`. False where the name has no body or the disk could not give
         * it back (counted, `keepFailed`); `NoRoom` where the keeper has no room
         * for it (`raised`). Each keep enters the record the name leads to
         * now, so a name written anew while kept is kept again (its retired body
         * stays kept too); `unkeep` lets go of one keep, the oldest first, so a
         * retired body goes before the name's current one.
         *
         * @param {string} name
         */
        keep(name){
            usable();
            checkName(name);
            // One time for all its tries.
            let until = 0;
            for (let tries = 0; tries < KEEP_TRIES; tries++)
            {
                const got = enterKept(name);
                if (got !== COLD
                    || !raised(name, 'keepFailed', until ||= deadlineOf(URGENT_MS)))
                {
                    return keptAs(got);
                }
            }
            return keptAs(COLD);
        },

        /**
         * `keep` without blocking: the body brought back through `raiseAsync`.
         *
         * @param {string} name @returns {Promise<boolean>}
         */
        async keepLater(name){
            usable();
            checkName(name);
            const raiseAsync = keeper.raiseAsync;
            if (raiseAsync === undefined)
            {
                throw new Error('cache: these keeper calls cannot raise without blocking'
                    + ' (`raiseAsync`)');
            }
            for (let tries = 0; tries < KEEP_TRIES; tries++)
            {
                const got = enterKept(name);
                const place = new Int32Array(PLACE_WORDS);
                if (got !== COLD || !await raiseAsync(name, place))
                {
                    // Refused for room where waiting cannot help: said, not a false
                    // that looks like no body. Bodies others keep busy are a false,
                    // asked again later.
                    const why = NO_ROOM_REASONS[-place[P_ID]];
                    if (place[P_ID] < 0 && !waits(why, place))
                    {
                        counts.keepFailed++;
                        throw new NoRoom(name, lengthOf(name), /** @type {NonNullable<typeof why>} */ (why));
                    }
                    return keptAs(got);
                }
            }
            return keptAs(COLD);
        },

        /**
         * Lets go of one `keep` of `name`, the oldest: false where it is not kept here.
         *
         * @param {string} name
         */
        unkeep(name){
            usable();
            const kept = keeping.get(name);
            if (kept === undefined)
            {
                return false;
            }
            const { list } = kept;
            const entry = list[kept.head];
            const id = list[kept.head + 1];
            kept.head += 2;
            if (kept.head === list.length)
            {
                keeping.delete(name);
            }
            else if (kept.head * 2 > list.length)
            {
                list.splice(0, kept.head);
                kept.head = 0;
            }
            entries.leave(entry, id);
            held(-1);
            counts.unkept++;
            return true;
        },

        /**
         * `name`'s hot body held in place for a holder on any thread - the frames of a
         * space that map it (`Frames.source` with `body`) - until `unlend(hold)` on any
         * thread: `{ hold, at, length, memory }`, its record entered (the keeper neither
         * cools nor moves it), `at` its place in `memory`, the one the reader reads. A
         * cold body is brought back first, as `keep` does. Null where the name has no
         * body or it could not be brought back. The hold names no thread: its holder
         * lets it go, as a space does when it unmaps the frames or ends.
         *
         * @param {string} name
         * @returns {{ hold: number, at: number, length: number, memory: WebAssembly.Memory }
         *     | null}
         */
        lend(name){
            usable();
            checkName(name);
            // One time for all its tries.
            let until = 0;
            for (let tries = 0; tries < KEEP_TRIES; tries++)
            {
                forget(name);
                const found = lookUp(name);
                if (found === undefined)
                {
                    return null;
                }
                if (index.enter(found.id))
                {
                    if (index.holds(found.id, found.nameAt, name.length, found.epoch))
                    {
                        const base = index.at(found.id);
                        const words = index.cover(found.id);
                        const at = wordPlace(words[base + R_OFFSET]);
                        const length = words[base + R_LENGTH];
                        try
                        {
                            reach(at + length);
                        }
                        catch (e){
                            index.leave(found.id);
                            throw e;
                        }
                        counts.lent++;
                        return { hold: found.id, at, length, memory };
                    }
                    index.leave(found.id);
                    continue;
                }
                const state = index.state(found.id);
                if (state !== COLD && state !== MOVING)
                {
                    return null;
                }
                try
                {
                    if (!raised(name, 'misses', until ||= deadlineOf(URGENT_MS)))
                    {
                        return null;
                    }
                }
                catch (e){
                    if (e instanceof NoRoom)
                    {
                        return null;
                    }
                    throw e;
                }
            }
            return null;
        },

        /**
         * Return each hold exactly once through any reader of the same index.
         * An empty count is detected, but a duplicate can consume another
         * reader's count because the hold identifies only the record.
         *
         * @param {number} hold
         */
        unlend(hold){
            usable();
            if (!index.tryUnlend(hold))
            {
                unlendsRefused++;
                return;
            }
            counts.unlent++;
        },

        /**
         * What this reader did, counted: `keeping`, the keeps not let go of;
         * `holding`, the reads that returned a promise not settled yet, and
         * `oldestHoldMs`, how long the oldest of them has held its body (null
         * where none holds).
         */
        /**
         * Done with: every record this reader is still inside is left - reads
         * held until a promise settles, keeps - what it reserved, held or claimed
         * and did not commit is given up, and its thread's repair taken off its
         * identities. Every call after it but `figures` (and `close` again) throws.
         * A close never refuses.
         */
        close(){
            if (closed)
            {
                return;
            }
            // Its holds this thread's no longer, whatever settles or ends after.
            leaveHolds(index.keeper, heldHere);
            heldHere = 0;
            closed = true;
            holds.clear();
            // The keeps let go of here count as let go of: `keeping` falls to 0.
            for (const kept of keeping.values())
            {
                counts.unkept += (kept.list.length - kept.head) / 2;
            }
            keeping.clear();
            entries.close();
            // What it reserved, held or claimed and did not commit given up: a reader
            // closed commits nothing, and its room would wait for its thread's gone.
            for (const [name, slot] of writing)
            {
                if (slot >= 0)
                {
                    lift(slot);
                    endOf(name);
                }
            }
            writing.clear();
            younger.clear();
            older.clear();
            written = undefined;
        },

        figures(){
            let oldestHoldMs = null;
            for (const since of holds.values())
            {
                oldestHoldMs = performance.now() - since;
                break;
            }
            return { ...counts, remembered: younger.size + older.size,
                keeping: counts.kept - counts.unkept, holding: holds.size,
                oldestHoldMs, leavesRefused: entries.refused() + unlendsRefused };
        },
    };
    return self;
}

/** @typedef {ReturnType<typeof createReader>} Reader */
