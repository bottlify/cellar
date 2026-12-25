/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's index as every thread sees it: ranges of the one memory every
 * thread maps (`arena.js`), which the keeper writes and every thread reads
 * without asking anyone, found from one range of words, the root, whose
 * place in the memory is all a thread is told.
 *
 * - `records`: one record a name, at a fixed place (its id), in chunks of
 *   `RECORD_CHUNK` records the root lists: a chunk added is a record's room
 *   to grow, and a record never moves, as readers and the keeper meet on its
 *   state word in place. A record says where the name's body is -- an offset
 *   in the memory while hot, a pack and an offset on the disk -- and, in one
 *   word, its state and how many threads read the body now. One word so that
 *   a reader coming in and the keeper taking the body away are decided by
 *   one compare-and-swap: the keeper takes only a body no one reads, a reader
 *   enters only a body still hot. After each chunk's records, a bit a record
 *   for the reservations let go of (`letGoOf`).
 * - `names`: each name, in UTF-16 units, in one range: appended once and
 *   moved only when the keeper packs them, into the same range or a larger
 *   one as they grow, the epoch moved around it (`H_NAMES_EPOCH`), so within
 *   an epoch where a name lies says which name it is. A record says where in
 *   the memory its name lies.
 * - `table`: name -> record, open addressing over the record's ids, its place
 *   and generation in the root. The keeper builds a larger one when this one
 *   fills and gives the old one's range back: a thread that read the old
 *   place takes only candidates from it, each checked against its record, so
 *   a range written over since is a miss, never another name's record.
 *
 * A record's fields other than the state word change only while its state
 * says no reader can be inside (writing, moving, cold, gone), and the state is
 * stored after them: whoever enters a hot record reads its place as the keeper
 * wrote it. A record no name leads to any more (retired, then left by its
 * readers) goes back to the keeper for another name; so an id a thread
 * remembers, or found a moment before, may be another name's by the time it
 * enters, and a thread checks where the record's name lies (`holds`) once
 * inside.
 */

import { GRAIN } from './buddy.js';
import { WrongLayout, bufferReaching, bufferTo, numberOf, reaches } from './bytes.js';
import { isShared, newBuffer } from './memory64.js';

/** Records a run holds at most: an id fits in 20 bits. */
export const MAX_RECORDS = 1 << 20;
/** Records a chunk holds. */
export const RECORD_CHUNK = 1 << 12;
/** Names' units the index holds at most. */
export const MAX_NAME_UNITS = 1 << 25;

/** The records' header, in 32-bit words. */
export const HEADER_WORDS = 18;
// A stripe belongs to one frame space while it changes a record's reader count.
// Other readers need no stripe. A competing space can fill or settle later.
const TRANSFERS = 64;
const TRANSFER_AT = HEADER_WORDS;
/** The high bit travels with the count, even when the keeper retires the body. */
export const TRANSFER = 1 << 31;
/** Records made, the ones gone back to the keeper for another name included. */
export const H_COUNT = 0;
/** The keeper's clock, in ms since the store opened: a reader's use is stamped with it. */
export const H_TICK = 1;
/** Units of `names` in use. */
export const H_NAMES = 2;
/** What the words mean (`CACHE_LAYOUT`), so that memory of another layout, or none, is refused. */
export const H_LAYOUT = 3;
/**
 * Records whose room a thread let go of, counted by that thread: a
 * reservation abandoned (or memory held given back), a retired record its last
 * reader left, a writer a newer write of its name overtook. The keeper takes
 * their room back before it places anything when the count moved (a reserve,
 * a raise, a take of the account), so room let go of is room again at once,
 * not at a sweep. The record of each is a bit in `shared.letGo`, so the keeper
 * reads the records named, not every record: a bit is set before this count
 * moves (`viewIndex().letGoOf`).
 */
export const H_LET_GO = 4;
/**
 * Moved by the keeper around each time it packs the names together (odd
 * while it does): a name lies where it was written until then, and a place
 * a reader remembers from before may be another name's after.
 */
export const H_NAMES_EPOCH = 5;
/** Where the table lies: its place (`placeWord`), its slots, its generation. */
export const H_TABLE = 6;
export const H_TABLE_SLOTS = 7;
export const H_TABLE_GENERATION = 8;
/**
 * Where the readers' entries lie (`entered.js`): their place (`placeWord`), 0 for
 * none; how many identities' places and how many entries a place.
 */
export const H_ENTRIES = 9;
export const H_ENTRY_PLACES = 10;
export const H_ENTRY_SLOTS = 11;
/**
 * Where the names lie: their range's place (`placeWord`). A record's name
 * (`R_NAME`) is its place in units from there, so it reaches as far as a place
 * word does, as every range these words name (`wordAt`).
 */
export const H_NAMES_AT = 12;
/**
 * Counted up at a body a name is given (a writer's commit, a page the keeper put
 * out) while a wait for a name is counted beside it, and those waits: a thread that
 * waits for a name not there yet (`Reader.waitFor`) counts itself before it looks,
 * and sleeps on the word; a commit that finds none counted moves nothing, as the
 * look of a wait counted after it sees the body.
 */
export const H_COMMITS = 13;
export const H_COMMIT_SLEEPS = 14;
/**
 * Claims and reservations of threads said gone taken back by another thread -
 * the repair of a gone (`viewIndex().takeBackOf`), or a claim that found its
 * claimer gone - counted where it happened, so the keeper's figures say it.
 */
export const H_TAKEN_BACK = 15;
/**
 * The keeper's number, two words drawn at random as it made the index
 * (`drawNumber`): what tells this keeper from any other whatever object a
 * thread reaches its memory through - two copies of `shared` posted apart are
 * two memory objects over one keeper (`numberOf`).
 */
export const H_KEEPER = 16;
/** The layout these words are in: changed with any word's meaning. */
export const CACHE_LAYOUT = 0x43430d08;
/** After the header, each chunk of records' place (`placeWord`), 0 for none yet. */
export const ROOT_RECORDS = HEADER_WORDS + TRANSFERS;
/** The root's words, and its bytes. */
export const ROOT_WORDS = ROOT_RECORDS + MAX_RECORDS / RECORD_CHUNK;
export const ROOT_BYTES = ROOT_WORDS * 4;


/** A slot of the table a name left: passed over by a lookup, taken by the next name put there. */
export const TABLE_LEFT = -1;


/**
 * What a body's place is a multiple of: the buddy's grain, as every body of a
 * shared segment lies on one, and one with a segment of its own at the
 * segment's start (a multiple of 4096).
 */
export const PLACE_GRAIN = GRAIN;
/**
 * The most bytes a place word names (`placeWord`): 2^32 grains, 2 TiB. The
 * farthest any of Cellar's words reaches into a memory - a page's number, an
 * account's units and a frame's page reach further - so it is the most a run's
 * memory may be (`createMemory`).
 */
export const PLACE_REACH = 2 ** 32 * PLACE_GRAIN;
/**
 * A place as a word holds it - a body's (`R_OFFSET`, `P_OFFSET`, the remote wire)
 * and each range of the index the root names (`H_TABLE`, `H_NAMES_AT`, `H_ENTRIES`,
 * the chunks of records): in grains, so a word reaches `PLACE_REACH`. One off the
 * grain or past that is refused: it would be read back elsewhere.
 *
 * @param {number} place
 */
export const placeWord = place=>{
    if (!(Number.isInteger(place) && place >= 0 && place % PLACE_GRAIN === 0
        && place < PLACE_REACH))
    {
        throw new RangeError(`cache: a place at ${place}: a word holds a place on a grain`
            + ` of ${PLACE_GRAIN} below ${PLACE_REACH}`);
    }
    return place / PLACE_GRAIN;
};
/** The place word `word` holds (`placeWord`). @param {number} word */
export const wordPlace = word=>(word >>> 0) * PLACE_GRAIN;

/**
 * The memory's word a range of the index begins at, from the place word the root
 * names it by (`placeWord`): the whole of what a place word reaches, where a word
 * index in a word would stop at 2^32 words, 16 GiB.
 *
 * @param {number} word
 */
export const wordAt = word=>(word >>> 0) * (PLACE_GRAIN / 4);

/** One record, in 32-bit words. */
export const RECORD_WORDS = 12;
export const R_HASH_A = 0;
export const R_HASH_B = 1;
/**
 * State in the top 8 bits; in the 24 below, the readers inside (`HOT`,
 * `RETIRED`) or the reservation's mark (`WRITING`, `RETIRED_WRITING`).
 */
export const R_STATE = 2;
export const R_SEGMENT = 3;
/**
 * The body's place in the memory, in grains of `PLACE_GRAIN` bytes: a word holds
 * 2 TiB of them, past every memory, where its bytes would stop at 4 GiB.
 */
export const R_OFFSET = 4;
export const R_LENGTH = 5;
/** `H_TICK` at the last use. */
export const R_TICK = 6;
/** The name's place, in units from the names' range (`H_NAMES_AT`); -1 for none. */
export const R_NAME = 7;
export const R_NAME_LENGTH = 8;
/** The pack holding the body on the disk, -1 for none. */
export const R_PACK = 9;
export const R_PACK_OFFSET = 10;
export const R_FLAGS = 11;
/**
 * The identity whose claim or reservation the record is (`Reader.claim`, a
 * reserve of a reader opened with one), 0 for none: what the repair of that
 * identity's gone looks for. The word of `R_PACK_OFFSET`, read as this only
 * while the state is a claim or a reservation (`CLAIMED`, `WRITING`,
 * `RETIRED_WRITING`) and its flags say `F_OWNED`: one has no copy on the disk
 * (`R_PACK` -1), and a record keeps its 48 bytes.
 */
export const R_OWNER = R_PACK_OFFSET;
/** A chunk of records: their words, then their let-go bits, a bit a record. */
export const RECORD_CHUNK_WORDS = RECORD_CHUNK * RECORD_WORDS + RECORD_CHUNK / 32;

/** The body has no other source: it may go to the disk, never away. */
export const F_ONLY_COPY = 1;
/** The disk's copy is the body's: going cold writes nothing. */
export const F_ON_DISK = 2;
/** Asked away while read: the keeper takes it once the readers are out. */
export const F_DROP = 4;
/** On the disk only for this run: the saved index leaves it out (`disk: 'run'`). */
export const F_THIS_RUN = 8;
/** Never written to the disk (`disk: 'never'`). */
export const F_NO_DISK = 16;
/**
 * Idle, it stays hot: it leaves only when its room is wanted (`idle: 'stay'`),
 * for a body read again long after it was written. This run's alone: a saved
 * index keeps no more of a body's flags than `F_ONLY_COPY`.
 */
export const F_FOR_ROOM = 32;
/**
 * Memory held (`hold`): a reservation its holder writes and reads in place
 * for as long as it holds it, never taken back by `abandonAfterMs`. This
 * run's alone, as every reservation is.
 */
export const F_HELD = 64;
/**
 * A claim or a reservation of an identity's, whose `R_OWNER` names it: the
 * keeper's, never asked for. A reservation of none leaves the word as it was (a
 * copy's place once), so a writer of no identity writes nothing more for it.
 */
export const F_OWNED = 128;
/**
 * The disk's copy is one a run before wrote and the disk was not sure to hold: its bytes' sum is
 * looked at as they are first read (`body-sum.js`). The keeper's, never asked for.
 */
export const F_DOUBT = 256;
/** Memory held asked for zero (`hold`'s `zero`): said to the keeper with `F_HELD`, never kept. */
export const F_ZERO = 512;

/**
 * What a reservation may ask for, as a word (`reserveFlags`): its record's own
 * flags, the keeper storing the word as it is asked. `F_HELD` is `hold`'s.
 */
const ASKED = F_ONLY_COPY | F_THIS_RUN | F_NO_DISK | F_FOR_ROOM | F_HELD
    | F_ZERO;

/**
 * Whether `flags` is a reservation's word: no bit a reservation does not ask
 * for, no body both on the disk for this run only and never on it, and zero asked of memory held
 * alone.
 *
 * @param {number} flags
 */
export const isFlags = flags=>flags === (flags | 0) && (flags & ~ASKED) === 0
    && (flags & (F_ZERO | F_HELD)) !== F_ZERO
    && (flags & (F_THIS_RUN | F_NO_DISK)) !== (F_THIS_RUN | F_NO_DISK);

/** Throws where `flags` is no reservation's word (`isFlags`). @param {number} flags */
export const checkFlags = flags=>{
    if (!isFlags(flags))
    {
        throw new RangeError(`cache: reservation flags ${String(flags)}`);
    }
};

/**
 * Throws where a reservation of `length` bytes with `flags` is no request at
 * all: one domain for a reader, the keeper and a remote keeper, checked before
 * anything is changed for it. A length past what any segment holds is a
 * request still, which the keeper refuses as too large, however it is sent.
 *
 * @param {number} length @param {number} flags
 */
export const checkReserve = (length, flags)=>{
    checkFlags(flags);
    if (!Number.isInteger(length) || length < 0)
    {
        throw new RangeError(`cache: a body of ${length} bytes`);
    }
};

/**
 * Where a body may go on the disk: `kept` there and named in the saved index
 * for the next run (the default), there for this `run` only (a cold body that
 * means nothing to the next run: texels a GPU was given, say), or `never`
 * (one the disk must not hold, or not worth a write).
 *
 * @typedef {'kept' | 'run' | 'never'} DiskPolicy
 */

/**
 * The word a `reserve` or a `put` asks with, made once by whoever writes a
 * kind of body, not at each write: `onlyCopy`, bodies that cannot be made
 * again, which go to the disk and never away; `disk`, where a body may go on
 * the disk (`DiskPolicy`); `idle`, whether an idle body goes by the keeper's
 * idle rule (`'go'`) or stays until its room is wanted (`'stay'`). No options
 * are 0; an option it does not name is refused.
 *
 * @param {{ onlyCopy?: boolean, disk?: DiskPolicy, idle?: 'go' | 'stay' }} [options]
 */
export function reserveFlags(options = {}){
    // A name it does not know (a flag an earlier version had) is no flag set quietly.
    for (const name of Object.keys(options))
    {
        if (name !== 'onlyCopy' && name !== 'disk' && name !== 'idle')
        {
            throw new RangeError(`cache: no reserve flag ${name}`);
        }
    }
    const { onlyCopy = false, disk = 'kept', idle = 'go' } = options;
    if (disk !== 'kept' && disk !== 'run' && disk !== 'never')
    {
        throw new RangeError(`cache: a disk policy of ${String(disk)}`);
    }
    if (idle !== 'go' && idle !== 'stay')
    {
        throw new RangeError(`cache: an idle policy of ${String(idle)}`);
    }
    return (onlyCopy ? F_ONLY_COPY : 0) | (disk === 'run' ? F_THIS_RUN : disk === 'never'
        ? F_NO_DISK : 0)
        | (idle === 'stay' ? F_FOR_ROOM : 0);
}

/**
 * Room the keeper granted, as the words of a record its asker owns and hands
 * to every reserve (`KeeperCalls.reserve`), so that a reserve makes no object:
 * the body's record, the segment and the place to write it at (`P_OFFSET`, its
 * place in the memory in grains: `wordPlace` reads it), and the reservation's
 * mark, which `commit` names.
 */
export const P_ID = 0;
export const P_SEGMENT = 1;
export const P_OFFSET = 2;
export const P_MARK = 3;
export const PLACE_WORDS = 4;

/**
 * Why room was refused, written negated into `P_ID` of the asker's place (a
 * record is never negative), so a refusal makes no object either: the body is
 * larger than the budget ever holds; the index has no record for its name; the
 * bodies that would make room are busy now (read, being written or moved, let
 * go of and not taken back yet, or able to leave from the keeper's next tick),
 * so asking again later may find it; the disk refused a body that could leave
 * only through it; nothing that could ever leave by itself makes room (held
 * memory, only copies with no disk, the budget others' takes hold). 0 is a
 * keeper that says nothing (a reader's own calls).
 */
export const REFUSED_LARGE = 1;
export const REFUSED_RECORD = 2;
export const REFUSED_BUSY = 3;
export const REFUSED_DISK = 4;
export const REFUSED_NOTHING = 5;
/**
 * No pack is open to take a body that could leave only through the disk (the
 * first still opening, or the open one past its reach while the next opens):
 * the open ends on a turn of the keeper's thread's loop.
 */
export const REFUSED_NOT_READY = 6;
/**
 * Why a claim was refused, as a reserve says why (`Keeper.claim`): the name is
 * being made - another's claim, or a reservation not committed yet - or it has
 * a body, hot, cold or being moved.
 */
export const REFUSED_MAKING = 7;
export const REFUSED_THERE = 8;
/**
 * The identity a claim or a reservation was asked for was said gone by the
 * time the keeper granted it (its request answered after its thread ended):
 * taken back at once (`openKeeper({ identities })`).
 */
export const REFUSED_GONE = 9;
/**
 * The memory refused the range a body needs though the budget has room (its arena
 * had no free pages): the room is held by others' takes, given back as they give it.
 */
export const REFUSED_HELD = 10;

/** No body: never had one, or dropped; or a record no name leads to any more. */
export const GONE = 0;
/**
 * Being written by the thread that reserved it. No one reads a body being
 * written, so the word's low bits are not readers but the reservation's mark,
 * which the writer's `commit` names: a reservation the keeper took back (its
 * writer gone, `abandonAfterMs`) is no writer's to commit any more.
 */
export const WRITING = 1;
/** In a segment. */
export const HOT = 2;
/** On the disk only. */
export const COLD = 3;
/**
 * The keeper is moving the body: out of its segment (to the disk or away),
 * back from the disk, or held while room for the name's next body is found.
 * The keeper's thread does nothing else meanwhile, so a call to it is answered
 * once the move is over.
 */
export const MOVING = 4;
/**
 * A body whose name was written anew while it was read: the name leads to a
 * new record now, the readers inside this one finish, no one enters, and its
 * room goes once they are out, the record with it.
 */
export const RETIRED = 5;
/**
 * A reservation whose name was written anew before it was committed: the
 * name leads to a new record, the mark is kept, and the room goes once the
 * writer commits or abandons, or the keeper takes it back.
 */
export const RETIRED_WRITING = 6;
/**
 * Claimed: being made by the identity its record names (`R_OWNER`), with no
 * room yet, as the body's length is not known until it is made. The low bits
 * are the claim's mark, as a reservation's are; the claimer's reserve of the
 * name places the body in this record, which goes on `WRITING`. Lifted, to
 * `GONE`, by the claimer giving up, a keeper taking it back as it takes back a
 * reservation, or the repair of the claimer's gone; retired, as a reservation
 * is, when a write that claimed nothing overtakes it.
 */
export const CLAIMED = 7;

const READERS = 0xffffff;

/** @param {number} word */
export const stateOf = word=>(word >>> 24) & 127;
/** @param {number} word */
export const readersOf = word=>word & READERS;
/** @param {number} state @param {number} [readers] */
export const stateWord = (state, readers = 0)=>((state << 24) | readers) | 0;
/** A retired record's word with its last reader in it. */
export const RETIRED_LAST = stateWord(RETIRED, 1);

/**
 * Two 32-bit lanes of FNV-1a over the name's UTF-16 units, each from its own
 * basis, into `lanes`: the table probes by the first, a record is matched by
 * both and then by its name. Written into an array the caller keeps, so a
 * lookup makes nothing on the heap; always an `Int32Array`, so the stores
 * here meet one kind of array (fed two, a miss ran a third slower, V8).
 *
 * @param {string} name @param {Int32Array} lanes
 */
export function hashInto(name, lanes){
    let a = 0x811c9dc5;
    let b = 0x050c5d1f;
    for (let i = 0; i < name.length; i++)
    {
        const unit = name.charCodeAt(i);
        a = Math.imul(a ^ unit, 0x01000193);
        b = Math.imul(b ^ (unit + i), 0x01000193);
    }
    lanes[0] = a | 0;
    lanes[1] = b | 0;
}

/**
 * The two lanes of `hashInto`, in an array of their own.
 *
 * @param {string} name
 * @returns {[number, number]}
 */
export function hashName(name){
    const lanes = new Int32Array(2);
    hashInto(name, lanes);
    return [lanes[0], lanes[1]];
}

/**
 * Throws where `name` is not a string: anything else has no units to hash and
 * no length to keep, and would be written into the names as nothing.
 *
 * @param {unknown} name
 */
export const checkName = name=>{
    if (typeof name !== 'string')
    {
        throw new TypeError(`cache: a name is a string, not`
            + ` ${name === null ? 'null' : typeof name}`);
    }
};

/**
 * Whether this page can share memory between threads. Without it (a page not
 * cross-origin isolated) every buffer is an ArrayBuffer of this thread's own,
 * and the cache is one thread's: the keeper's and its readers', all of them
 * here. Asked when a buffer is made, not when this module is loaded.
 */
export const canShare = ()=>typeof SharedArrayBuffer === 'function';

/**
 * A buffer every reader of the cache reads: shared where memory can be.
 *
 * @param {number} bytes @returns {SharedArrayBuffer}
 */
export const sharedBuffer = bytes=>newBuffer(bytes, canShare());

/**
 * Where the index lies: the memory every thread maps and its root's byte
 * offset in it. What a thread is handed to open the cache, once.
 *
 * @typedef {{ memory: WebAssembly.Memory, root: number }} SharedIndex
 */

/**
 * The index as this thread reads it, over the memory `place` names: views of
 * the whole memory made again once it grew past them (a chunk the keeper
 * added after this thread looked), a record's words found through the root.
 *
 * @param {SharedIndex} place
 */
export function viewIndex(place){
    const memory = place?.memory;
    const root = place?.root;
    if (!(memory instanceof WebAssembly.Memory) || !Number.isInteger(root) || root < 0
        || root % 4 !== 0 || !reaches(memory, root + ROOT_BYTES))
    {
        throw new WrongLayout('cache');
    }
    /** The words of the whole memory, as long as it was when last made. */
    /** @type {Int32Array} */
    let words = new Int32Array(bufferReaching(memory, root + ROOT_BYTES));
    /** The names' units of the whole memory, likewise. */
    /** @type {Uint16Array} */
    let names = new Uint16Array(words.buffer);
    /**
     * The root's words. A shared memory's views stay whole as it grows; a
     * memory of one thread's (a page that cannot share) detaches them, so
     * this too is made again.
     */
    let header = new Int32Array(words.buffer, root, ROOT_WORDS);
    if (header[H_LAYOUT] !== CACHE_LAYOUT)
    {
        throw new WrongLayout('cache');
    }
    /** The table as this thread last read where it lies, and its generation. */
    let table = /** @type {Int32Array} */ (new Int32Array(0));
    let generation = -1;
    /**
     * Both views made again over the memory as it is now, as far as `end`
     * bytes where it reaches them: never the buffer this thread saw before
     * another grew it (`reaches` asks again only where it looks short).
     *
     * @param {number} [end]
     */
    const grown = (end = 0)=>{
        const buffer = bufferTo(memory, Math.max(end, root + ROOT_BYTES));
        words = new Int32Array(buffer);
        names = new Uint16Array(buffer);
        header = new Int32Array(buffer, root, ROOT_WORDS);
        // The table read again where the root says it lies.
        generation = -1;
    };
    /**
     * The word chunk `chunk` of records begins at: a chunk never moves once
     * listed, and the keeper lists it before it counts a record of it
     * (`H_COUNT`), so an id under the count has its chunk for good. An id
     * from anywhere else (a table range given back) is checked against the
     * count first (`findIn`).
     *
     * @param {number} chunk
     */
    const baseOf = chunk=>wordAt(header[ROOT_RECORDS + chunk]);
    /**
     * The word record `id` begins at, in `words`. A memory of one thread's
     * detaches the views as it grows (no length then): they are made again
     * first. A shared one never does, and is not asked.
     *
     * @param {number} id
     */
    let lastId = -1;
    let lastAt = 0;
    const at = isShared(memory.buffer)
        ? (/** @type {number} */ id)=>(id === lastId ? lastAt
            : (lastAt = baseOf((lastId = id) >>> 12) + (id & (RECORD_CHUNK - 1)) * RECORD_WORDS))
        : (/** @type {number} */ id)=>{
            if (header.length === 0)
            {
                grown();
            }
            return baseOf(id >>> 12) + (id & (RECORD_CHUNK - 1)) * RECORD_WORDS;
        };
    /**
     * The words, as far as record `id` at least.
     *
     * @param {number} id
     */
    const cover = id=>{
        if (at(id) + RECORD_WORDS > words.length)
        {
            grown((at(id) + RECORD_WORDS) * 4);
        }
        return words;
    };
    /** The word holding record `id`'s let-go bit. @param {number} id */
    const letGoWordOf = id=>baseOf(id >>> 12) + RECORD_CHUNK * RECORD_WORDS
        + ((id & (RECORD_CHUNK - 1)) >>> 5);
    /**
     * Tells the keeper record `id`'s room is let go of: its bit first, then
     * the count that sends the keeper to the bits, so a keeper that sees the
     * count sees the bit.
     *
     * @param {number} id
     */
    const letGoOf = id=>{
        const word = letGoWordOf(id);
        if (word >= words.length)
        {
            grown((word + 1) * 4);
        }
        Atomics.or(words, word, 1 << (id & 31));
        Atomics.add(header, H_LET_GO, 1);
    };
    /** The commit word moved and its waits woken where one is counted (`committed` below). */
    const committed = ()=>{
        if (Atomics.load(header, H_COMMIT_SLEEPS) !== 0)
        {
            Atomics.add(header, H_COMMITS, 1);
            Atomics.notify(header, H_COMMITS);
        }
    };
    /**
     * Record `id`'s claim or reservation, its state `word` as the caller loaded
     * it, taken back for a thread said gone: a claim or a reservation gone, its
     * room the keeper's again as an abandon's is; one retired, left by its
     * writer. False where the word moved since. Counted (`H_TAKEN_BACK`); the
     * waits are the caller's to wake.
     *
     * @param {number} id @param {number} word
     */
    const takeBack = (id, word)=>{
        const to = stateOf(word) === RETIRED_WRITING ? stateWord(RETIRED) : stateWord(GONE);
        if (Atomics.compareExchange(cover(id), at(id) + R_STATE, word, to) !== word)
        {
            return false;
        }
        letGoOf(id);
        Atomics.add(header, H_TAKEN_BACK, 1);
        return true;
    };
    /** The table where the root says it lies now. */
    const tableNow = ()=>{
        const now = Atomics.load(header, H_TABLE_GENERATION);
        if (now !== generation)
        {
            const from = wordAt(Atomics.load(header, H_TABLE));
            const slots = Atomics.load(header, H_TABLE_SLOTS);
            if (from + slots > words.length)
            {
                grown((from + slots) * 4);
            }
            table = words.subarray(from, from + slots);
            generation = now;
        }
        return table;
    };
    /** The lanes of the name being looked up. */
    const lanes = new Int32Array(2);
    /** Where the name `find` matched last lies in `names`. */
    let matched = -1;

    /**
     * The record holding `name`, or -1; where the name lies in `matched`.
     * An entry is a candidate only, checked against its record, and only
     * for an id the keeper has counted.
     *
     * @param {string} name
     */
    const find = name=>{
        hashInto(name, lanes);
        // An answer holds only from a table that did not move while it was
        // read: a range given back may read as no entry, or as a record the
        // name has left.
        for (;;)
        {
            const slots = tableNow();
            const seen = generation;
            const id = findIn(slots, lanes[0], lanes[1], name);
            if (Atomics.load(header, H_TABLE_GENERATION) === seen)
            {
                return id;
            }
        }
    };
    /**
     * The record holding `name` through `slots`, or -1.
     *
     * @param {Int32Array} slots @param {number} a @param {number} b @param {string} name
     */
    const findIn = (slots, a, b, name)=>{
        const mask = slots.length - 1;
        for (let slot = a & mask, probes = 0; probes <= mask;
            slot = (slot + 1) & mask, probes++)
        {
            const entry = Atomics.load(slots, slot);
            if (entry === 0)
            {
                return -1;
            }
            // A record not counted yet (or no record: a range given back
            // holds anything) has no words to check.
            if (entry < 0 || entry > Atomics.load(header, H_COUNT))
            {
                continue;
            }
            const view = cover(entry - 1);
            const base = at(entry - 1);
            if (view[base + R_HASH_A] === a && view[base + R_HASH_B] === b
                && view[base + R_NAME_LENGTH] === name.length)
            {
                const from = view[base + R_NAME];
                if (sameName(from, name))
                {
                    matched = from;
                    return entry - 1;
                }
            }
        }
        return -1;
    };
    /** @param {number} nameAt  its place from the names' range (`R_NAME`) @param {string} name */
    const sameName = (nameAt, name)=>{
        if (nameAt < 0)
        {
            return false;
        }
        const from = wordAt(Atomics.load(header, H_NAMES_AT)) * 2 + nameAt;
        // In bytes: V8 13.6's Maglev has a view's `length` below zero from 2^31 on.
        const past = (from + name.length) * 2;
        if (past > names.byteLength)
        {
            grown(past);
            if (past > names.byteLength)
            {
                return false;
            }
        }
        for (let i = 0; i < name.length; i++)
        {
            if (names[from + i] !== name.charCodeAt(i))
            {
                return false;
            }
        }
        return true;
    };

    return {
        place,
        /** The keeper's number (`H_KEEPER`), the same through every copy of `shared`. */
        keeper: numberOf(header, H_KEEPER),
        /** The root's words: the header, then the chunks' places. */
        get header(){
            return header;
        },
        /** The words of the memory as far as this thread has looked: `cover` reaches further. */
        get words(){
            return words;
        },
        /** The names' units of the memory as far as this thread has looked. */
        get names(){
            return names;
        },
        /** Both views made again over the memory as it is now: after a range past them. */
        grown,
        at,
        cover,
        letGoWordOf,
        find,
        /** Where the name the last `find` found lies in `names`. */
        matched: ()=>matched,
        table: tableNow,
        /** @param {number} id @param {number} owner */
        claimTransfer(id, owner){
            const slot = TRANSFER_AT + id % TRANSFERS;
            return Atomics.compareExchange(header, slot, 0, owner) === 0;
        },
        /**
         * Finish or undo the marked change. After a stop the mark itself says whether
         * the count still needs changing. A reused record has no mark of this stripe.
         * @param {number} id @param {number} owner @param {boolean} keep
         */
        finishTransfer(id, owner, keep){
            const slot = TRANSFER_AT + id % TRANSFERS;
            if (Atomics.load(header, slot) !== owner)
            {
                return;
            }
            const view = cover(id);
            const state = at(id) + R_STATE;
            let word = Atomics.load(view, state);
            if ((word & TRANSFER) !== 0)
            {
                const delta = TRANSFER + (keep ? 0 : 1);
                word = Atomics.sub(view, state, delta) - delta;
            }
            // Also replay a notification interrupted after the decrement or
            // after setting the bit. The keeper rechecks the record.
            if (word === stateWord(RETIRED))
            {
                letGoOf(id);
            }
            Atomics.store(header, slot, 0);
        },
        /**
         * Enters a hot record to read its body: true where it is hot and now
         * counts this reader, false where it is not hot.
         *
         * @param {number} id @param {number} [mark]
         */
        enter(id, mark = 0){
            const view = cover(id);
            const index = at(id) + R_STATE;
            for (;;)
            {
                const word = Atomics.load(view, index);
                if (stateOf(word) !== HOT || readersOf(word) === READERS)
                {
                    return false;
                }
                if (Atomics.compareExchange(view, index, word, (word + 1) | mark) === word)
                {
                    return true;
                }
            }
        },
        /**
         * Leaves record `id`; the last reader of a retired one lets its room
         * go, as an abandon does.
         *
         * @param {number} id
         */
        leave(id){
            if (Atomics.sub(cover(id), at(id) + R_STATE, 1) === RETIRED_LAST)
            {
                letGoOf(id);
            }
        },
        /**
         * A numeric lend identifies only a record. Refuse an empty count in
         * the same step as the decrement so concurrent returns cannot borrow
         * from the state bits. Ordinary reads keep the single subtraction.
         *
         * @param {number} id
         */
        tryUnlend(id){
            if (header.length === 0)
            {
                grown();
            }
            if (!Number.isInteger(id) || id < 0 || id >= Atomics.load(header, H_COUNT))
            {
                return false;
            }
            const view = cover(id);
            const index = at(id) + R_STATE;
            let word = Atomics.load(view, index);
            // A reused record may carry a writer's mark in the count bits.
            while ((stateOf(word) === HOT || stateOf(word) === RETIRED) && readersOf(word) !== 0)
            {
                const seen = Atomics.compareExchange(view, index, word, word - 1);
                if (seen === word)
                {
                    if (word === RETIRED_LAST)
                    {
                        letGoOf(id);
                    }
                    return true;
                }
                word = seen;
            }
            return false;
        },
        letGoOf,
        /**
         * A name was given a body, or its making ended without one (a claim or a
         * reservation let go of or taken back), its state stored: the commit word
         * moved and its waits woken, where one is counted - one load where none is.
         */
        committed,
        /**
         * Every claim and reservation of `owner`, a thread said gone, taken back -
         * the repair of its gone, which any thread's reader of an identity runs
         * (`entered.js`) - and the waits woken where one was. A walk of the records
         * the index counts: a gone is rare, and a claim held by a thread that died
         * mid-call names it only in its record.
         *
         * @param {number} owner
         */
        takeBackOf(owner){
            let any = false;
            const count = Atomics.load(header, H_COUNT);
            for (let id = 0; id < count; id++)
            {
                const view = cover(id);
                const base = at(id);
                // The state first, then whose it is: the keeper writes the owner
                // before it stores the state, and only the state's own exchange
                // takes it back.
                const word = Atomics.load(view, base + R_STATE);
                const state = stateOf(word);
                if ((state === CLAIMED || state === WRITING || state === RETIRED_WRITING)
                    && (view[base + R_FLAGS] & F_OWNED) !== 0 && view[base + R_OWNER] === owner
                    && takeBack(id, word))
                {
                    any = true;
                }
            }
            if (any)
            {
                committed();
            }
        },
        takeBack,
        /** @param {number} id */
        state: id=>stateOf(Atomics.load(cover(id), at(id) + R_STATE)),
        /** The names' epoch now (`H_NAMES_EPOCH`): odd while the keeper packs them. */
        epoch: ()=>Atomics.load(header, H_NAMES_EPOCH),
        /**
         * Whether record `id`, entered or its state read just before, is the
         * name that lies at `nameAt`, `length` units long, found at names'
         * epoch `epoch`: a name stays where it was written until the keeper
         * packs the names, which moves the epoch first, so within one where it
         * lies says which it is. Inside a record the answer holds until this
         * thread leaves; outside, for the state read before it. The epoch is
         * loaded last: the state the thread saw was stored after any packing
         * that gave the record to a name of another epoch, so the load sees it
         * moved; and the entering, a read-modify-write, keeps the lookup's
         * plain reads of the names before it. A plain read of it is enough:
         * the entering or the state's load already synchronizes with the
         * commit stored after the epoch moved, and an atomic load right
         * after the entering waited for it on arm64 (a hit 132-134 ns, read
         * plain 127-129, Apple M4 Pro, Node 24.10, 8 rounds).
         *
         * @param {number} id @param {number} nameAt @param {number} length @param {number} epoch
         */
        holds(id, nameAt, length, epoch){
            const base = at(id);
            return words[base + R_NAME] === nameAt && words[base + R_NAME_LENGTH] === length
                && header[H_NAMES_EPOCH] === epoch;
        },
        /**
         * Where record `id`'s name lies in `names`, -1 for none: its place from
         * the names' range, which the keeper moves only between two moves of the
         * epoch.
         *
         * @param {number} id
         */
        nameAt(id){
            const from = cover(id)[at(id) + R_NAME];
            return from < 0 ? -1 : wordAt(Atomics.load(header, H_NAMES_AT)) * 2 + from;
        },
        /**
         * Record `id`'s use stamped with the keeper's clock, read plain: a stamp is an
         * age, which a tick stored a moment ago or now leaves the same.
         *
         * @param {number} id
         */
        stamp(id){
            const view = cover(id);
            view[at(id) + R_TICK] = header[H_TICK];
        },
    };
}

/** @typedef {ReturnType<typeof viewIndex>} IndexView */
