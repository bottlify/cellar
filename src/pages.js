/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * pages - one memory's 64 KiB pages handed out to every thread from one account
 * kept in the memory itself, the memory as long as the highest page given.
 *
 * The account is a lock word, its count of pages and three bit sets at a place of
 * the memory the host names: the pages given now, the pages given once, and those
 * of them zeroed since (`zeroAhead`). Any
 * thread that holds the memory opens the same account and takes from it with
 * Atomics, so two
 * threads never take one page. Pages are taken from the bottom, single or in
 * runs, and a page past the memory's length grows the memory to it first: what
 * the memory holds, and what the system counts of it, is what was given, never
 * the most it may hold. A thread's views of the memory made before it grew are
 * made again once it reaches past them (`buffer` says the memory's now).
 *
 * A page given before comes back with `given` set: its bytes are whoever held it
 * last, and the taker zeroes it where that matters. One zeroed while it was free comes
 * as one never given: its mark goes with the take. A memory just made is zero,
 * so a new account needs no writing; one reused is zeroed by whoever reuses it
 * (`pagesAccountBytes` says how much).
 *
 * After the pages the account may have address room (`room`), which no take reaches:
 * a range reserved there (`reserveRun`) holds addresses and nothing of the account,
 * and its owner charges it a page of the account as each of its pages is reached
 * (`charge`), as a system with virtual memory commits a page of a reservation. A
 * room page's word after the pages' says whether it is charged, so a give finds the
 * charges of its range there and a repair counts them again. A room page's
 * bit of the second set says it was charged: a reservation zeroes those as it
 * takes them, and the rest, never written, are zero and held by nothing.
 *
 * A thread can end at any point - a worker terminated, between any two of its
 * stores - so nothing it holds is left nobody's. Each page has a word that is
 * the truth of it, changed in one atomic step at a time: 0 free, a taker's
 * opening id while taken and not placed, PLACED once its taker placed it
 * somewhere of its own (`placed`). The bit set of pages taken is a hint for
 * finding free ones fast, set after the word and mended by whoever finds it
 * stale; the counts are kept beside. An opening's id is its thread's identity
 * (`identity.js`), and every call that changes the account checks its fence
 * first. Whoever owns a thread that is finished says it gone (`gone(id)`, or
 * the identity's `gone`, which runs this): fenced, the grow lock it held
 * waited for a bounded time and then broken (a grow is one call, so nothing
 * is left half done), the pages it took and had not placed given back, and
 * the hints and counts made again from the words.
 */

import { TURNS, deadlineOf, hold, letGo, mayBlock, nextTurn, publish, sharedOnly, waitFor, wake,
    whole }
    from './bell.js';
import { HOME_COST, KIND_EVICTING, KIND_WRITING, RUNS_WEIGHED, RUN_APART, RUN_PINNED,
    RUN_WAITED, SPACE_GIVING, SPACE_KINDS, SPACE_PINS, homesWanted, runFor, runKinds }
    from './frame-words.js';
import { WrongLayout, bufferReaching, bufferTo, bytesOptions, lengthOf,
    reaches, viewReaching, zero }
    from './bytes.js';
import { growMemory, isShared } from './memory64.js';
import { MOST_PLACES, breakOwned, lockOwned, unlockOwned } from './identity.js';
import { openQuiet } from './quiet.js';
import { WATCH_BYTES, isSigned, lateWriteOf, signPage } from './left-pages.js';

/** Fewer pages free than this and none is taken to be zeroed: a take must find each. */
const ZEROED_BESIDE = 64;

/** A page: what a wasm memory grows by, and what the account hands out. */
export const PAGE_BYTES = 65536;

/**
 * The account's words before its bit sets and its takers: the lock its growing is
 * taken under (its taker's id), its count, how many spaces of frames it has words
 * for, the locks broken, the pages given back for takers gone and the pages taken
 * and not placed.
 */
const H_LOCK = 0;
const H_COUNT = 1;
// Tells apart builds whose words of the account lie elsewhere: moved, as they are. With the
// tag before this one a thread would read another's words as its own.
const PAGES_LAYOUT = -0x50b70000;
const H_SPACES = 2;
const H_BROKEN = 3;
const H_RECLAIMED = 4;
/**
 * Of the demand, the part takers that are no space want (`withRoom`: a place, a
 * reach): a space gives for it past its share, as the run's own pages come before
 * any frame. Never more than the demand, so a taker that ended with its want in it
 * is met with the demand.
 */
const H_TAKERS = 5;
/**
 * The spaces of frames on the account (`openFrames`): the pages they want and
 * did not find, summed; the bell rung as a space gives pages for the demand,
 * with its sleepers; then a word a space (as many as the account was made for), 0 where none, else
 * one more than the pages its frames hold - the one record of them, which only
 * that space moves (and its repair makes again), so no two words disagree. While
 * its head is being made, the word is its maker's id, negated (`joinSpace`), so
 * one stopped before its head records it is found and the word freed (`unjoin`).
 */
const H_DEMAND = 6;
const H_ROOM = 7;
const H_ROOM_SLEEPS = 8;
// One coordinator across the spaces that can name the same physical
// page. Only binding changes and recovery touch this word.
export const BINDING_LOCK = 9;
/**
 * The commit charge, as a system with a page file keeps it: the frames backed in
 * every space - mapped or given a source, resident or on the disk - each one page
 * of the hot memory or of the page file. Its words: one a space, after the spaces'
 * words, the one record of that space's charge, which its repair makes again; the
 * account's charge is their sum, never a word of its own (word 9 coordinates frame bindings), so a
 * charge given back is one step on its space's word. After the charges, an epoch a
 * space's word, moved on as each space joins it, which names a space with the word's
 * place (`joinSpace`). Then the limit it may not pass (the hot memory and the page
 * file's room), 0 for none.
 */
const H_COMMIT_LIMIT = 10;
/**
 * The pages of address room after the account's pages (`room`): ranges reserved
 * there are charged a page of the account as each of their pages is reached.
 */
const H_ROOM_PAGES = 11;
/**
 * The run asked of the spaces of frames (`askRun`): pages one after another, which
 * pages given apart do not make. Its length (0 for none; the id, negated, of a thread that
 * asks or lets go, which alone writes the words after it and whose `gone` frees it); where
 * it is made, chosen by
 * the first space that looks (the index of its first page, 1 more; 0 not chosen yet);
 * its asker's id, whose `gone` lets it go; its generation, moved on at each ask, so a
 * space's answer to an ask let go of reaches no other; the causes spaces refused it for
 * (`RUN_PINNED`, `RUN_APART`, or-ed), and how many refused; when it was asked
 * (`Date.now()`'s low 32 bits: one clock for every thread), past which by `ROOM_MS` any
 * thread lets it go; the index below which no run is chosen any more, past a page a
 * space found it could not give; and how many spaces looked at the run chosen and found
 * nothing of theirs in the way, none putting a frame out for it before every space that
 * holds a page has (a space whose pinned frame is there would else see the others'
 * frames put out for a run it then refuses). Once chosen, its pages are kept for it:
 * given back, they are free, and no take but a run of exactly them takes them - a page
 * a space gives for it would else go to the next fault.
 */
const H_RUN = 12;
const H_RUN_AT = 13;
const H_RUN_BY = 14;
const H_RUN_GEN = 15;
const H_RUN_WHY = 16;
const H_RUN_REFUSED = 17;
const H_RUN_SINCE = 18;
const H_RUN_FLOOR = 19;
const H_RUN_SEEN = 20;
/**
 * The run's clock hand over the account's pages (`hand`): the one clock a thread short of
 * pages walks, putting out a cold frame of whichever space holds the page (`framer`),
 * as a system trims any process's working set.
 */
const H_CLOCK = 21;
/**
 * The pages a giver that is no space - the keeper, cooling its bodies to the disk until
 * whole segments go - said it may give for the demand (`setSpare`): what a space short of
 * pages waits for once no frame of any space can go, where else it is refused at once.
 */
const H_SPARE = 22;
/**
 * Moved on, and its sleepers woken, each time the want rises - a space's demand, a
 * taker's, a run asked: the word a giver that is no space (the keeper) sleeps on
 * (`onWanted`), so it answers at once, not at its next sweep.
 */
const H_WANTS = 23;
/**
 * The takers that wait for room (`withRoom`), a place each in a table after the binding
 * journal (`HERE`): the thread's id, its ticket (0 while the place is being taken) and the
 * pages it waits for (0 where they need not be one after another and are more than one:
 * its own take wants them), then how many of them it no longer counts on what is on its
 * way for (`late`); then 1 where it found nothing at its last look but frames of others that
 * wait, or waits for the slot of a run (`heldUp`); then the spaces it is inside sections of as
 * it waits (`INSIDE_MOST` places, each 1 more, 0 after the last): no frame of them leaves
 * before it does, so no other's want is met there (`waitedIn`); then what it lacks beside its
 * run (`H_LACK`).
 * `H_WAITERS` counts the takers there in its low bits - the one load a take makes to
 * know that nobody waits - and its own changes above them, so no late count replaces a
 * newer one; `H_TICKET` is the last ticket handed out: the older one goes first.
 */
const H_WAITERS = 24;
const H_TICKET = 25;
const WAITERS_MASK = 0xff;
const HERE = 64;
const HERE_WORDS = 9;
/**
 * The spaces a waiting taker names as those it is inside sections of: a thread that serves
 * several processes may be inside one's as it works in another's. One inside more of them
 * says every space (-1), so none is taken from under it.
 */
const INSIDE_MOST = 3;
const H_HELD = 4;
const H_INSIDE = 5;
/** How many pages a run's taker lacks beside its run, wanted as single ones (`lacks`). */
const H_LACK = 8;
/**
 * Moved on at each step of a giver: a page given back, a frame or a body written. What
 * a taker that waits tells a slow giver from one that stopped by.
 */
const H_STEPS = 26;
/** Who said `H_SPARE`: gone, it gives nothing. */
const H_GIVER = 27;
/**
 * 1 once any thread opened a space's frames with a page file: a dirty frame may go to it.
 * Never 0 again, that thread gone or not: a taker then waits its bound before it is refused.
 */
const H_FILED = 28;
/**
 * Where the homes begin and how many there are, each one more (`openPages`' `homes`), and the space
 * that has them, one more.
 */
const H_HOMES_AT = 34;
const H_WINDOW = 35;
const H_HOMES = 36;
/** Counts the takers refused as nothing could give (`refusedAlone`), so two are not for each other. */
const H_REFUSALS = 37;
/**
 * The page below which the homes are the program's (`homesFor`), and the pages of them the keeper
 * was told of so far (`homesAhead`): others take there only where nothing else is free.
 */
const H_EDGE = 38;
const H_CLEARED = 39;
/** The place last asked for that the keeper said holds what never moves (`homeStays`), 1 more. */
const H_STAYS = 40;
/**
 * How many threads may each have homes wanted now that the cache has a page of (`clearHomes`), a
 * word each: a page, 1 more, and a length above it. One more thread waits for a word.
 */
const PLACES = 8;
/**
 * The waits for pages that took `LONG_MS` and more, on any thread: how many, the ms of all, and
 * of the longest its ms, its pages wanted, its thread and the one whose section held it, 0 for
 * none, each by its identity's place.
 */
const LONG_WORDS = 6;
const LONG_MS = 1000;
/** The mark the keeper's pages are placed with, 0 while there is no keeper to move out of one. */
const H_MOVES = 41;
/**
 * The last want (`H_WANTS`) the giver that is no space answered whole, with its sleepers: what a
 * charge refused waits on (`weighedAnew`). Not the room bell: that one says there is room, and an
 * answer may be that there is none.
 */
const H_ANSWERED = 42;
const H_ANSWERED_SLEEPS = 43;
/**
 * What the keeper found as it made no run: the ask's generation, the pages free one after another
 * and the longest it could make, for the refusal to say.
 */
const H_FOUND = 44;
const H_FOUND_FREE = 45;
const H_FOUND_MOST = 46;
/**
 * The last charge or take refused, for a report by any thread (`figures().refused`): how many were,
 * then the numbers of `REFUSED` as they were at it.
 */
const H_REFUSED = 47;
const REFUSED = /** @type {const} */ (['by', 'wanted', 'committed', 'limit', 'taken', 'frames',
    'others', 'spare', 'free', 'demand', 'word', 'cache', 'storage', 'memoryHeld', 'stays',
    'unmarked']);
/**
 * Of them, of the pages of others: the keeper's; what its segments held as it last said what is
 * spare, the memory held in them and the bodies that stay, which it took off; those placed with
 * no mark. And what refused: the commit limit, or that no page came.
 */
const REFUSED_BY = ['', 'limit', 'pages'];
/** The keeper's word at it: not asked, asked and not answered (gone, or late), answered. */
const WORDS_SAID = ['not asked', 'no answer', 'answered'];
/**
 * Then four words a space: the pages its frames hold, its charge, its word's epoch, and
 * where its head lies (`joined`), so any thread opens any space by its place alone.
 */
const H_SPACE_AT = 118;
/**
 * The floor of the cache, in pages (`setFloor`), and how many pages its keeper holds: while it
 * holds fewer, the pages it lacks are counted with those charged (`H_CHARGED`), so no take but
 * its own has them. Both changed under the account's lock.
 */
const H_FLOOR = 64;
const H_CACHED = 65;
/** The takes there were pages for but for the floor, and which had none. */
const H_FLOOR_STOPS = 66;
/**
 * The pages held back (`setHeldBack`), charged as those the cache lacks are: any page may be
 * taken, only not so many at once. Let out for good (`more`), changed under the account's lock.
 */
const H_BACK = 67;
/**
 * What was let out of them, for a report: how many entries there are, then `LET_OUT_MOST` of two
 * words, the cause and the half minute since the account was made, and the pages. One entry for a
 * cause in a half minute; once all are there the last goes on counting.
 */
const H_LET_OUT = 68;
const LET_OUT_MOST = 24;
/** When the account was made, `Date.now()`'s low 32 bits. */
const H_MADE = 117;
/** What had pages held back let out: nothing could go for a want; a wait stood too long; frames
 * came straight back; a body or the index found no room. */
export const LET_OUT = /** @type {const} */ (['refused', 'stood', 'soon', 'body']);
/** How many pages held back are let out at once, at least: 4 MiB. */
const MORE = 64;
/** A thread that stood for room so long has pages held back instead: half a picture. */
const STOOD_MS = 8;
/**
 * How many pages of the room are charged: as many of the account's may not be taken, whichever
 * they are, so a charge stands in no run's way. Changed with the room pages' words under the
 * account's lock, and counted again from them by a repair.
 */
const H_CHARGED = 31;
/**
 * With any charged: how many pages may be taken yet, signed, in the low bits (`leftBits`), below
 * the round of the count that made it. A take lowers it after its claim; a give raises it after,
 * only in the round it read before its page was free. So it is low where they cross a count,
 * never high, and one that finds it below 0 has it counted again (`countLeft`).
 */
const H_LEFT = 32;
/**
 * The counts made, whole: a give that slept through half the rounds the word tells apart raises
 * nothing. It could else find its round come again, and one page too many be taken.
 */
const H_ROUNDS = 33;
/**
 * The asks let go of past their bound (`overdue`), which no sound run meets, and those that
 * gave way to another (`askRun`).
 */
const H_OVERDUE = 29;
const H_GAVE_WAY = 30;
/** Binding journal in the account. A positive entry names a page
 * being returned. A negative one names a wait being published, with
 * its space and operation in the next word. @param {number} spaces */
export const bindingJournal = spaces=>H_SPACE_AT + 4 * spaces;
/** Beside the spaces' causes, the keeper's: it can make no such run, and it is making it now. */
const RUN_NOT_KEPT = 4;
const RUN_KEEPING = 8;
/** It is the keeper's to make, of its bodies alone: no space chooses it till it said none. */
const RUN_TO_KEEPER = 32;
/**
 * The words that answer an ask - why it was refused, by how many, its floor - hold the ask's
 * generation above these bits: an answer that comes late changes no ask after it (`sayRun`).
 * As many of its low bits as fit: one late by a whole turn of them, 2^13 asks and more, would
 * pass. The floor's are as many as the account's pages need (`floorBits`).
 */
const WHY_BITS = 8;
const REFUSED_BITS = 18;
const either = (/** @type {number} */ was, /** @type {number} */ by)=>was | by;
const without = (/** @type {number} */ was, /** @type {number} */ by)=>was & ~by;
const more = (/** @type {number} */ was, /** @type {number} */ by, /** @type {number} */ most)=>
    Math.min(was + by, most);
const higher = (/** @type {number} */ was, /** @type {number} */ by)=>Math.max(was, by);
/** The spaces of frames an account has words for unless it is told: a process each. */
const SPACES = 64;
/** No homes. */
const NO_HOMES = Object.freeze({ at: 0, count: 0 });
/**
 * The first homes, which others take last of all, before there is a program as well: 128 MiB, an
 * eighth of fewer. A program's image and its libraries lie there.
 */
const HOMES_LEAST = 2048;
/** How long a take that never moves waits for the keeper to leave a run below the homes. */
const CLEAR_MS = 8;
/** The places tried in one take, in that time together, and how long one not cleared is passed. */
const CLEAR_TRIES = 4;
const STAYS_MS = 1000;
/** The program's part of the homes grows by this many pages at a time. */
const EDGE_STEP = 64;
/** The pages a range that grows is given beside a program's homes, at least: 4 MiB. */
const GROW_LEAST = 64;
/**
 * A step past the memory's end: what it grows by at the least, and the pages left free below a
 * range that grows and lies past it, which those taken one by one fill before they reach it. A
 * 16th of its length, 1 to 4 MiB: an engine that writes every page a memory grows by
 * (JavaScriptCore) has the step in use, and each growth has every thread make its views anew.
 */
const STEP_LEAST = 16;
const STEP_MOST = 64;
/** The pages below a program's homes the cache leaves for what never moves: 16 MiB of them. */
const LOW_KEPT = 256;
/** A place wanted in one word: the page and 1 more in the low bits, the length above. */
const PLACE_SHIFT = 18;
const PLACE_PAGE = (1 << PLACE_SHIFT) - 1;
const PLACE_MOST = (1 << 32 - PLACE_SHIFT - 1) - 1;
/** Of a place's word: its bodies are moved where there is room, and none is let go of for it. */
const PLACE_GENTLY = 1 << 31;
/** @param {number} index @param {number} length */
const placeAsked = (index, length, gently = false)=>(length << PLACE_SHIFT) | (index + 1)
    | (gently ? PLACE_GENTLY : 0);

/** The most spaces an account has words for: the places a frame's page word names. */
const SPACES_MOST = 1 << 16;
/** A room page's word (`charges`): charged now; charged ever, so its memory is held. */
const CHARGED = 1;
const TOUCHED = 2;
/**
 * Pages of the commit limit no frame is promised: with the RAM and the page file full to it, a
 * frame comes back only after another left, which needs a place there first.
 */
export const SWAPPED = 4;
/**
 * An arena's extension asked by one that need not know which pages are zero.
 *
 * @type {number[]}
 */
const NOT_ASKED = [];
/** A page's word once its taker placed it. */
const PLACED = -1;
/**
 * A page's word once a space of frames placed it for a frame, this plus the space's place
 * (`framedBy`): a page that can leave, by its frame put out - by that space, or by any
 * thread short of pages (`framer` names the space it opens). Below every owner's mark,
 * which is never past `MARK_MOST`.
 */
export const FRAMED = -(2 ** 31);
/** The page word of a frame of the space at place `place` (`placed(page, 1, framedBy(place))`). @param {number} place */
export const framedBy = place=>FRAMED + place;
/** Whether a page's word is a frame's (`framedBy`). @param {number} word */
const isFramed = word=>word < FRAMED + SPACES_MOST;
// A retiring shared page cannot be reclaimed as a dead thread's
// private take until every space has stopped naming its old placement.
// Place zero is never issued by identities. Leave all marks available.
const RETURNING = MOST_PLACES + 1;
/** The largest owner's mark (its size). Lower words are reserved by frames. */
const MARK_MOST = 2 ** 31 - SPACES_MOST;
/**
 * The marks of names (`namedMark`), from this size: above every run's and keeper's of a memory. The
 * name is in the mark, so any thread reads it off the page's word, and nothing keeps a list.
 */
export const NAMED = 2 ** 30;
const LETTERS = 27;
const NAME_MOST = 6;
/** The name asked last and its mark: one who places at every frame has one name, and a name read
 * by its letters makes some 200 bytes. */
let lastName = '';
let lastMark = 0;
/** The mark of pages placed under `name`, one to six letters from a to z. @param {string} name */
export const namedMark = name=>{
    if (name === lastName && lastMark !== 0)
    {
        return lastMark;
    }
    if (typeof name !== 'string' || !/^[a-z]+$/.test(name) || name.length > NAME_MOST)
    {
        throw new RangeError(`pages: a name is 1 to ${NAME_MOST} letters from a to z, not`
            + ` ${String(name)}`);
    }
    let word = 0;
    for (let i = 0; i < name.length; i++)
    {
        word = word * LETTERS + name.charCodeAt(i) - 96;
    }
    lastName = name;
    lastMark = -(NAMED + word);
    return lastMark;
};
/** The name in mark `mark`, '' where it is no name's. @param {number} mark */
const nameIn = mark=>{
    let name = '';
    for (let word = -mark - NAMED; word > 0 && word < LETTERS ** NAME_MOST;
        word = Math.floor(word / LETTERS))
    {
        name = String.fromCharCode(96 + word % LETTERS) + name;
    }
    return name;
};
/**
 * How long a taker that is no space waits with no step of any giver and none known to be
 * at it; also how long a run asked and not waited for is kept.
 */
const ROOM_MS = 1000;
/**
 * How long it waits for the next step of a giver known to be at it: a frame being written,
 * a put-out waiting for quiet, a keeper that said it may give. As long as a thread waits
 * for another's write of a frame (`frames.js`'s `BUSY_WAIT_MS`).
 */
const STEP_MS = 30_000;
/**
 * The longest a taker waits for more than a page, while a giver is at it: a fault has nothing
 * but its page to go on with, a run's asker (a table, a heap's growth) is told no and goes on
 * another way, so it is told in the time of a few slow writes and never holds its thread as
 * long as a fault may. Of a fault too, from its ask, where givers took steps meanwhile and
 * none brought its page: only one step may take as long as `STEP_MS`.
 */
const RUN_MS = 5000;
/** How long a taker refused keeps its place among those that wait, to ask again. */
const KEPT_MS = 1000;
/** How long a taker sleeps at most before it looks again, and where its own put-outs wait. */
const LOOK_MS = 50;
/** How long a run left to the keeper alone waits for its word. */
const KEEPER_MS = 500;
export const SETTLE_MS = 5;
export { KIND_EVICTING, KIND_WRITING, RUN_APART, RUN_PINNED, RUN_WAITED, SPACE_GIVING,
    SPACE_KINDS };

/** What a thread's way to put frames out answers (`giveBy`), beside why nothing can go. */
export const ROOM_ASKED = 0;
/** Put-outs are on their way: this thread settles them once quiet. */
export const ROOM_COMING = 1;
/** The page file refused every one: tried again. */
export const ROOM_AGAIN = 2;
/** Nothing of any space can go but frames pinned: a pin ends by itself, and is waited for. */
export const ROOM_PINNED = 3;

/**
 * The bytes the account of `count` pages and `room` pages of address room after
 * them takes: its head with a word for each of `spaces` spaces of frames (a process
 * each; 64 by default), three bit sets of whole words, a word a page (free, its
 * taker's, or placed), and a word a page of the room (the page of the account that
 * pays for it, once it is reached).
 *
 * @param {{ count: number, spaces?: number, room?: number }} options
 */
export const pagesAccountBytes = options=>{
    const { count, spaces = SPACES, room = 0 } = bytesOptions('pagesAccountBytes',
        '{ count, spaces, room }', options);
    return (bindingJournal(spaces) + 3 + PLACES + LONG_WORDS + HERE * HERE_WORDS
        + 3 * Math.ceil((count + room) / 32)
        + count + 2 * room) * 4;
};

/** How many bits of `word` are set. @param {number} word */
const bitsOf = word=>{
    const pairs = word - (word >>> 1 & 0x55555555);
    const fours = (pairs & 0x33333333) + (pairs >>> 2 & 0x33333333);
    return Math.imul(fours + (fours >>> 4) & 0x0f0f0f0f, 0x01010101) >>> 24;
};

/**
 * The first index from `index` on whose page (`first + index`) is a multiple of
 * `unit`: a function of its own, so a search makes no closure.
 *
 * @param {number} index @param {number} unit @param {number} first
 */
const aligned = (index, unit, first)=>(unit === 1 ? index
    : Math.ceil((first + index) / unit) * unit - first);

/** A run's refusal (`refuseRun`'s causes, or-ed) in words. @param {number} length @param {number} why */
const runSaid = (length, why)=>`every run of ${length} page${length === 1 ? '' : 's'}`
    + ` among the pages free and the spaces' frames crosses ${[
        (why & RUN_PINNED) !== 0 ? 'a frame pinned there' : '',
        (why & RUN_APART) !== 0 ? 'a page that cannot leave (placed by another than the'
        + ' frames, or a frame with nowhere to go, or of a space the asker is inside a section'
        + ' of)' : '',
        (why & RUN_WAITED) !== 0 ? 'a frame of a space whose thread waits for pages itself,'
        + ' inside its section' : ''].filter(Boolean).join(' or ')}`;

/**
 * What `withRoom` throws where its take found no room, and why (`why`): `'none'`, no
 * space of frames holds a page to give; `'cannot-wait'`, this thread may not wait for
 * one; `'timed-out'`, the pages asked of the spaces were not given in time; `'pinned'`
 * too where no frame of any space can go and no giver that is no space said it may give: at
 * once, or, where only pins are in the way, once none was let go of within a second. For a
 * run: `'short'`, the pages free and the frames' together are fewer than it; `'pinned'`,
 * every run of its length crosses a frame pinned there; `'apart'`, every one crosses a
 * page that cannot leave (`RUN_PINNED`, `RUN_APART`). A
 * `RangeError`, so a place's or a reach's caller tells it as before; a taker that
 * answers in words of its own (an urgent reserve's `NoRoom`) reads `why`. `why` is an
 * open set: a minor version may add a value, so code that branches on it keeps a default
 * branch.
 */
export class RoomRefused extends RangeError {
    /**
     * @param {string} message
     * @param {'none' | 'cannot-wait' | 'timed-out' | 'short' | 'pinned' | 'apart'} why
     */
    constructor(message, why){
        super(message);
        this.name = 'RoomRefused';
        this.why = why;
    }
}

/** The refusal where nothing holds a page to give. @param {string} said */
const noneHeld = said=>new RoomRefused(`${said}; no space of frames holds a page to give`,
    'none');

/**
 * Whether what is taken can move when a program comes to where it lies: `'moves'`, a frame or a
 * body of the cache; `'stays'`, what is held long, the cache's bodies leaving for it below a
 * program's homes, some milliseconds waited for; `'stays-here'`, with no such wait: the keeper's
 * own, whose bodies cannot leave while it takes, a place that does not wait, a short loan.
 *
 * @typedef {'moves' | 'stays' | 'stays-here'} TakeKind
 */

/**
 * @typedef {Object} Pages
 * @property {() => ({ page: number, given: boolean } | null)} take
 *     the lowest free page; null where none is, or the memory would not grow to it
 * @property {(length: number, unit?: number, kind?: TakeKind) =>
 *     ({ page: number, given: number[] } | null)} takeRun  `length` pages one after another from
 *     a page whose number is a multiple of `unit` (1 by default), the lowest such run free: its
 *     first page and those of it given before; null where none is, or the memory would not grow
 *     to it. `kind` (`'stays'` by default) says where in an account with homes
 * @property {() => boolean} movesAside  {@internal} whether a run is asked and as many pages are
 *     free, or given back and waiting for quiet, as it is long, wherever they lie: frames in its
 *     way are moved to those outside it
 * @property {() => number} takeAside  {@internal} a free page outside the run chosen, for a frame
 *     moved out of its way, -1 where none is
 * @property {(length: number, unit?: number, limit?: number) => (number | null)}
 *     highestRun  within the first `limit` pages (default all), the first page of
 *     the highest run of `length` free pages starting at a multiple of `unit`, not taken: where
 *     a range that grows in place (`takeAt` after it) meets the lowest pages others take last;
 *     null where none is
 * @property {(length: number) => boolean} offHomes  {@internal} whether a run of `length` lies
 *     free off all the homes there are
 * @property {(length: number) => boolean} besideHomes  {@internal} whether a run of `length`
 *     pages is free beside the homes a space's program is on
 * @property {(length: number, unit?: number, among?: boolean) => (number | null)} roomToGrow
 *     {@internal} the first page of a free run of `length`, inside the memory's length or as near
 *     past it as can be; in an account with homes beside its program's, or `among` them. Null
 *     where there is none
 * @property {(length: number) => (number | null)} rowRoom  {@internal} in an account without homes,
 *     where a row of frames goes on: `length` free pages inside the memory's length, or half as
 *     many, or `length` past its end. Null where there are none
 * @property {(length: number, beside: number, row: number) =>
 *     ({ page: number, given: number[], length: number }[] | null)} takeGiven  {@internal}
 *     `length` pages in as few runs as may be, of those given before, and never given ones only
 *     for as many as those lack: from page `beside` on where it lies free, else where `row` of
 *     them lie. Fewer where they ran out or the memory would not have it; null where none given
 *     before is free
 * @property {(length: number) => ({ page: number, given: number[] } | null)} takeRow  {@internal}
 *     `length` pages in a row, taken: of those given before where so many free lie so, else the
 *     lowest row; null where there is none
 * @property {() => ({ page: number, length: number } | null)} homesAhead  {@internal} the homes the
 *     program's part grew by since this was asked last, for the keeper to move its bodies out of
 * @property {() => number} homesEnd  {@internal} the page past the program's part of the homes,
 *     0 in an account without
 * @property {() => ({ page: number, length: number, gently?: boolean } | null)} placeWanted
 *     {@internal} the pages `clearHomes` waits for, and `placeCleared` that the keeper did what
 *     it can of them
 * @property {(page: number) => boolean} homeStays  {@internal} whether the keeper said of page
 *     `page`, asked for last (`clearHomes`), that it holds memory there (`Reader.hold`), which
 *     never moves
 * @property {(place: { page: number, length: number, gently?: boolean }, stays?: boolean)
 *     => void} placeCleared
 *     {@internal}
 * @property {() => number} longestSeen  {@internal} the longest free run the last `highestRun`
 *     that found none met: no run longer is there to look for, but the one kept
 * @property {(most: number) => number} zeroAhead  zeroes `most` free pages at most of those given
 *     before, on this thread, so that whoever takes them writes no zeros: how many it did, fewer
 *     than `most` where no more are to be done, or a thread waits for pages, or few are free. For
 *     a thread with nothing to do, a little at a time: a page takes it about 7 us
 * @property {(page: number, length: number) => ({ page: number, given: number[] } | null)}
 *     takeAt  the `length` pages from `page`, where all are free: as `takeRun` answers;
 *     null where one is taken, they lie outside the account, or the memory would not grow
 * @property {(offset: number, avoid: number, length: number) =>
 *     ({ page: number, given: number[] } | null)}
 *     takeInWord  {@internal} take just one page at offset 0..31 in a free bitmap word
 * @property {(length: number) => (number | null)} reserveRun  {@internal} `length` pages of the
 *     room one after another, the lowest such run free, taken as `takeRun` takes (to be `placed`)
 *     and charged nothing: its first page, its pages zeros; null where none is, or the memory would
 *     not grow to it
 * @property {(page: number) => (boolean | null)} charge  {@internal} page `page` of a range
 *     reserved in the room and placed, charged a page of the account, placed with the range's mark:
 *     true; false where it was charged already (by another meanwhile too); null where it is not and
 *     no page of the account is free; throws for a page of no such range. A page charged is zeroed
 *     by the next reservation of it
 * @property {(page: number) => boolean} charged  {@internal} whether room page `page` is charged
 * @property {(page: number) => number} uncharge  {@internal} room page `page`'s charge given back,
 *     as its range is: 1; 0 where it has none; -1 where its charge was not placed with the range's
 *     mark any more (given by a host by hand), left as it is and its record cleared
 * @property {() => { free: number, frames: number, placed: number, marks: Map<number, number>,
 *     taken: Map<number, number> }} holders  who holds the account's pages now, one walk of
 *     the words read as they are - a figure, for a taker refused to say whom it waits for
 *     (an urgent reserve's `'held'`): the pages free; those every space's frames hold; those
 *     placed with no mark (the frames' among them); by mark, those placed with one (a
 *     memory's run, an arena of its own mark); by opening, those taken and not placed yet
 * @property {(page: number) => string} nameOn  the name `holderOf` says page `page` is placed
 *     with, '' for none: no object made for it
 * @property {(page: number) => { by: 'free' | 'taken' | 'frames' | 'cache' | 'placed',
 *     id: number, name?: string }} holderOf  who holds one page now, for a report: nobody
 *     (`free`, as a page outside the account); an opening that took it and has not placed it yet
 *     (`taken`, `id` the opening's); a space's frames (`frames`, `id` the space's place); the
 *     keeper's cache; or it is `placed` otherwise, `id` its mark's size, 0 for none, or `name`
 *     where it was under one (`named`, or a memory's `place` and `spans` by their `name`)
 * @property {(names: (mark: number) => number) => void} nameBy  {@internal} what says the name's
 *     mark a page placed with `mark` is under, 0 for none: the memory's, by a run's record
 * @property {(name: string) => number} named  the mark to place pages under a name with
 *     (`placed`, and `retake` before they are given back), one to six letters from a to z:
 *     what `holderOf` says they are, on any thread
 * @property {(mark: number) => void} movedBy  {@internal} the keeper's pages are placed with
 *     `mark`, and it moves out of them when asked (`clearHomes`); 0 as it closes
 * @property {(page: number) => boolean} movable  {@internal} whether page `page` is placed as those
 * @property {(page: number) => number} placedAs  {@internal} the mark page `page` is placed with,
 *     -1 for none, by an owner that is no space's frames; 0 for any other page
 * @property {(page: number) => number} markOf  {@internal} the mark page `page` is placed with (-2
 *     or less), 0 for a page free, taken, or placed with none
 * @property {(mark: number) => number[]} marked  {@internal} the account's pages placed with `mark`
 *     (-2 or less), the room's not looked at: one walk of the words, read as they are
 * @property {number} room  the pages of address room after the account's pages
 * @property {(page: number) => void} give  a page taken, back; throws for one not taken
 * @property {(page: number, length?: number, mark?: number) => void} placed  the `length`
 *     pages from `page`, taken by this opening, placed where its owner keeps them: no
 *     longer given back if this opening is said gone; throws for one this opening did not
 *     take. `mark` (-2 down to -(2^31 - 1)) names whose placed pages they are, where an
 *     owner gives them back by it (`retake`): a memory's run its slot's; `FRAMED` a
 *     space's frame's; the rest -1, placed
 * @property {(page: number, mark?: number) => boolean} retake  page `page`, placed with
 *     `mark`, taken again by this opening, as its giving back begins: a thread that ends
 *     before it gives it leaves it its own, which its `gone` gives back; false, nothing
 *     changed, for one not placed with that mark - another owner's. With no mark, a page
 *     placed with none, for an owner whose own record says the page is its (a space's
 *     state page, by its page word)
 * @property {(id: number, recorded?: (page: number) => boolean | number) => number} gone
 *     another opening's thread ended: the grow lock it held broken, and the pages it took
 *     and had not placed given back (how many) - but those `recorded` says the account's
 *     owner keeps somewhere of its own, placed now (`FRAMED` where it answers that, a
 *     space's frame's)
 * @property {() => void} close  this opening ends of its own: the pages it took and never
 *     placed given back, its repair taken off its identity's table; calls after it throw
 * @property {() => number} demand  the pages spaces of frames want and did not find: one
 *     load, every space's slow path reads it
 * @property {(pages: number) => void} want  {@internal} a space adds the pages it did not find
 * @property {() => number} wants  {@internal} the count the want moved on by: a word a server of
 *     this thread's waits watches (`serveWhileWaiting`'s `bell`, at `wantsAt()`)
 * @property {() => import('./bell.js').DoorbellMemory} wantsAt  {@internal} that word's
 *     place
 * @property {(answer: () => void, inWait?: () => void) => () => void} onWanted  {@internal}
 *     `answer` run on this thread's event loop each time the want rises (a space's demand, a
 *     taker's, a run asked), the turn after, and `inWait` by every wait for room of this
 *     opening, once a rise, before it sleeps; the function that stops both. The keeper's
 *     answer to the run's memory
 *     (`Arena.onWanted`); nothing where the memory is not shared or the platform has no
 *     `Atomics.waitAsync`, the keeper's sweep answering then
 * @property {(pages: number) => number} met  {@internal} pages taken off the demand, never past 0:
 *     how many
 * @property {() => number} takersDemand  {@internal} of the demand, what takers that are no space
 *     want (`withRoom`), which a space gives for past its share
 * @property {<T>(wanted: number, take: (a: any, b: any) => (T | null),
 *     refused: (a: any, b: any) => string, a?: any, b?: any, until?: number) => T} withRoom
 *     `take(a, b)`'s
 *     answer, the one way a taker that is no space takes pages (a place, a reach): where
 *     it answers null and a space's frames hold pages, on a thread that may wait, the page
 *     it lacks stands in the demand until it has it, and `take` is made again each time the
 *     room bell rings. It waits as long as a giver is at it - a frame being written, a
 *     put-out waiting for quiet, a keeper that may give - up to 30 s from its last step, and
 *     a second with none; a page that comes is the oldest waiting taker's.
 *     Throws a `RoomRefused` (a RangeError), `refused(a, b)` and why, where it is still
 *     null. A `wanted` of more than one is a run: pages given apart make none, so the run
 *     itself is asked (`askRun`), refused at once where the spaces cannot make it. Its
 *     values
 *     passed as `a` and `b` to functions made once, a caller makes no closure
 * @property {(length: number) => number} askRun  {@internal} a run of `length` pages asked of the
 *     spaces of frames, by a taker that needs them one after another and found none (a
 *     place, a keeper's index grown, `withRoom`'s run): the first space that looks
 *     chooses where (`chooseRun`) and puts its frames there out; their pages given back
 *     are kept for it - free, taken by no take but a run of exactly them, which lets the
 *     ask go. Its generation, never 0; one run is asked at a time: 0, nothing asked, where
 *     another is. Let go of by its take, `dropRun`, this opening's `gone`, or any thread
 *     once it is older than `ROOM_MS` (an ask after it, a take that meets its pages) and its
 *     asker does not wait for it (`withRoom`); 0 too where another waits for a run before it
 * @property {(generation: number) => boolean} runAsks  {@internal} whether the run this opening
 *     asked at `generation` is still asked
 * @property {(generation: number) => number} runRefused  {@internal} why the run of `generation` is
 *     refused, once every space that holds a page refused it (`refuseRun`'s causes,
 *     or-ed); 0 while one has not
 * @property {() => void} dropRun  the run this opening asked let go of; nothing where none is
 * @property {() => ({ length: number, page: number, generation: number, floor: number,
 *     toKeeper: boolean } | null)} run  the run asked, for a space to answer: its length, its
 *     first page where
 *     a space chose it (-1 while none did), its generation, and the page below which none
 *     is chosen any more (`unchooseRun`), and whether it is the keeper's alone to make for now;
 *     null where none is
 * @property {(generation: number, page: number, keepers?: boolean) => number} chooseRun
 *     {@internal} the run of `generation` made at `page`, where no space chose it yet: the
 *     first page it is made at, this space's choice or one before it; -1 where that ask was let
 *     go of, or is the keeper's alone by now and this is not its choice (`keepers`)
 * @property {(generation: number, page: number, past: number) => void} unchooseRun  the
 *     choice of `page` for the run of `generation` taken back, a frame at `past - 1` unable
 *     to leave: the next space to look chooses again, from `past` on (its floor rises,
 *     never falls), so a run is chosen past every page found in the way, each once
 * @property {(generation: number, page: number) => boolean} seeRun  {@internal} this space looked
 *     at the run of `generation` chosen at `page` and found nothing of its own in the way: counted,
 *     once a choice (false where that ask or that choice is gone)
 * @property {(generation: number) => boolean} runSeen  {@internal} whether every space that holds a
 *     page has looked at the run of `generation` chosen now (`seeRun`): frames are put out
 *     for it only then
 * @property {(page: number) => boolean} framed  whether page `page` is placed for a frame
 *     of a space (`framedBy`): a page that can leave, whichever space holds it
 * @property {(page: number | null, forget: (page: number) => void) => boolean} returnShared
 *     {@internal} Under the binding guard, finish any interrupted return (null), or start one.
 * @property {(page: number, place: number) => boolean} frameShared  {@internal} under the binding
 *     and frame locks, claim a placement for a frame without a thread-owned interval
 * @property {(page: number, place: number, take?: boolean) => boolean} unframe  {@internal}
 *     under the space's lock, transfer its frame page directly to this opening
 *     with `take`, otherwise to an ordinary placement
 * @property {(page: number) => number} framer  {@internal} the place of the space whose frame page
 *     `page` holds (`framedBy`), -1 for a page no frame holds: the space a thread short of
 *     pages opens by that place (`openFrames({ pages, space })`) to put the frame out
 * @property {() => number} hand  {@internal} the run's clock hand moved on a page: the look it
 *     gives, a page's index once taken modulo the account's count
 * @property {() => { given: number, looked: number, found: number } | null} watched  what the watch
 *     of pages given back did on every thread of the run, null with none (`watchLeft`)
 * @property {() => number} spare  the pages a giver that is no space (the keeper) said it
 *     may give for the demand (`setSpare`)
 * @property {(pages: number, storage?: number, memoryHeld?: number, stays?: number) => void}
 *     setSpare  {@internal} that giver's word said anew, and what it is of, in pages
 * @property {(frames: number) => boolean} weighedAnew  {@internal} a charge of `frames` refused by
 *     the commit limit: the giver that is no space asked what it may give now (`spare`), as it
 *     says so at its sweeps alone, and waited for. False where the charge would pass the limit
 *     whatever it said, there is no such giver, or this thread may not wait for one of another
 * @property {(want: number) => void} answered  {@internal} that giver answered every want up to
 *     `want` (`wants`), whatever it had to give
 * @property {(place: number) => ({ space: number, at: number } | null)} spaceAt  {@internal} the
 *     space at place `place` and where its head lies, for any thread to open it by its place
 *     (`openFrames({ pages, space })`); null where none is joined there
 * @property {(opening: object, place: number, inside: (() => boolean) | null,
 *     heldBy?: () => number[]) => void} insideBy
 *     {@internal} `opening` of the space at `place` on this thread says whether the thread is
 *     inside a section of it, and the threads whose sections hold back what waits there for
 *     quiet; null as it closes
 * @property {(settle: (() => boolean) | null) => void} settledBy  what this thread does for others
 *     while it waits for pages, wherever in Cellar it waits (`withRoom`, a memory's `place`, a
 *     reader's room): called at each look, before the pages are asked for again, to let go of
 *     pages this thread keeps from them (lends told, answers read). It answers whether a reader
 *     has pages of this thread's still, which are then waited for as a slow giver is, not as a
 *     pin. It takes no pages itself; null for none
 * @property {(place: number) => boolean} heldHere  {@internal} whether this thread is
 *     inside a section of the space at `place`, by what its openings said (`insideBy`)
 * @property {() => void} seeWaited  {@internal} looks at who waits inside a section of what
 *     space, for `waitedIn`
 * @property {(place: number) => boolean} waitedIn  {@internal} whether a thread waits for pages
 *     inside a section of the space at `place`, as `seeWaited` last found, this thread
 *     while it waits among them: no frame of it leaves before that thread has its pages
 * @property {() => boolean} heldUp  {@internal} says that this thread, which waits, found
 *     nothing but such frames: whether it is refused, as it waits inside a section and so do all
 *     it waits for, each held up too - but the oldest of those that want a page
 * @property {() => boolean} filed  {@internal} whether any thread of the run opened frames with
 *     a page file (`haveFile`)
 * @property {() => void} haveFile  {@internal} this one did
 * @property {() => void} apart  {@internal} the take under way needs its pages in no row: more
 *     than one asked of `withRoom` is then no run
 * @property {() => number} late  {@internal} the pages takers wait for and no longer count on
 *     what is on its way for: it did not come by their first look
 * @property {() => ReturnType<Pages['run']>} wantedRun  {@internal} the run asked where nobody
 *     chose its pages and the keeper has not said it can make none
 * @property {() => void} putOutChosen  {@internal} the frames of a run chosen put out by this
 *     thread, where it has a way to and is inside no section: what a thread that sleeps in some
 *     other wait does for a taker of another's
 * @property {(generation: number, says: 'making' | 'none' | 'done', free?: number,
 *     most?: number) => void} keeperRun
 *     {@internal} the keeper's answer to it
 * @property {(place?: number, here?: boolean) => number} coming  {@internal} the pages on their
 *     way back in every space, or in the one at `place`; `here`, but those a section of this
 *     thread's own holds back, which come to no wait of its: put out and waiting for quiet,
 *     being written, or given once quiet. Read in the spaces' own words, so one whose put-out
 *     fails or whose thread's end is repaired is none of them any more
 * @property {() => void} step  {@internal} a giver made a step (a page given, a body written):
 *     the clock of every taker that waits begins again
 * @property {(give: ((wanted: number, run: ReturnType<Pages['run']>) => string | number)
 *     | null, spaceless?: boolean) => void} giveBy  {@internal} this
 *     opening's way to put out frames of any space
 *     itself, which `withRoom` uses before it waits (a thread's frames give it):
 *     it puts out what it can for `wanted` pages or the run asked, and answers whether that is
 *     on its way (`ROOM_COMING`), refused for now (`ROOM_AGAIN`) or neither (`ROOM_ASKED`), or
 *     why nothing can go, in words. `spaceless`: a thread's with no space of its own
 * @property {(generation: number, why: number, every?: boolean) => void} refuseRun  {@internal} a
 *     space can make no run of `generation`'s length, `why` saying what is in the way
 *     (`RUN_PINNED`, `RUN_APART`): once every space that holds a page refused it, `withRoom`
 *     refuses its run at once, saying why; `every`, refused for every space at once, by a thread
 *     that read them all
 * @property {(headAt?: number) => number} joinSpace  {@internal} a space being made, its head at
 *     byte `headAt` (none: no thread opens it by its place): its word taken as this opening's (its
 *     id, negated), its head's place recorded beside it (`spaceAt`), or throws where every space
 *     the account has words for (`openPages`'s `spaces`) is taken. The space: its word's place and
 *     the word's epoch, moved on, which every call naming it checks - a space ended names no word
 *     again
 * @property {(space: number) => void} joined  space `space`'s word, being made by any
 *     opening, made a space's that holds nothing: its maker recorded it in its head,
 *     whoever finishes the making
 * @property {(opening: number) => number} unjoin  {@internal} every word `opening` took as a space
 *     being made freed (how many): what a maker stopped before it recorded its space
 *     left
 * @property {number} spaces  how many spaces of frames the account has words for
 * @property {() => boolean} lookIn  {@internal} this thread is about to look at a space by its
 *     place on the account, and to take its lock, till `lookOut`: whoever ends one waits for
 *     that before its pages are given back. False where it was in already: no `lookOut` of its own
 * @property {() => void} lookOut  {@internal}
 * @property {() => number} looksTicket  {@internal} a ticket for a space just made one that ends,
 *     and `looksPassed` whether no other thread is in that came in before it
 * @property {(ticket: number) => boolean} looksPassed  {@internal}
 * @property {(space: number) => void} endSpace  {@internal} a space ended: its word free again;
 *     nothing for a space ended already, whoever holds its word since
 * @property {(space: number, delta: number) => void} hold  {@internal} the pages space `space`'s
 *     frames hold moved by `delta`
 * @property {(space: number, held: number) => void} holdNow  {@internal} the pages space `space`'s
 *     frames hold, said again (its repair, from its words)
 * @property {(space: number, frames: number, past?: boolean, taking?: number) => boolean} commit
 *     {@internal}
 *     `frames` frames of space `space` charged, where the charge stays within the limit less
 *     the pages the run holds for itself (none of which a frame can have), or
 *     whatever it is with `past`; `taking` pages taken for them already, no space's yet; false,
 *     nothing charged, where it would pass it or the space
 *     has ended
 * @property {(space: number, frames: number) => void} uncommit  {@internal} `frames` frames' charge
 *     given back: one step on the space's word, never a wait nor a lock; nothing where
 *     the space ended
 * @property {(space: number, frames: number) => void} commitNow  {@internal} space `space`'s
 *     charge, said again (its repair, from its words)
 * @property {() => number} committedNow  the frames every space is charged, summed:
 *     `figures().committed` alone, nothing made
 * @property {number} limit  the most frames every space may back at once, the hot pages
 *     and the page file's room, in pages; 0 for none
 * @property {(limit: number) => void} setLimit  the commit limit set, in pages (its maker's,
 *     `createMemory`); 0 for none
 * @property {number} floor  the pages of the cache's floor (`setFloor`), 0 for none
 * @property {(pages: number) => void} setFloor  the cache's floor set, in pages, by the account's
 *     maker: what its keeper lacks of it is no other take's, and counts as the run's own for the
 *     commit limit
 * @property {(on: boolean) => void} cacheTakes  {@internal} the takes from here on are the cache's,
 *     of its floor's pages first, until said off
 * @property {(by: number) => void} cached  {@internal} `by` pages more are the keeper's, or
 *     fewer, before it gives them; those it takes are counted by the take (`cacheTakes`)
 * @property {() => void} cachedNone  {@internal} the keeper ended: none are
 * @property {() => number} overFloor  {@internal} the pages the keeper holds past its floor, all it
 *     gives for a demand: Infinity with no floor
 * @property {number} heldBack  the pages of the RAM no take has yet (`createMemory`'s `resident`)
 * @property {(pages: number) => void} setHeldBack  how many are, set by the account's maker
 * @property {(pages: number, cause?: typeof LET_OUT[number]) => boolean} more
 *      `pages` of them and more let out, for good: whether
 *     any were held back. For a want nothing else can give for
 * @property {(space: number) => number} heldBy  the pages space `space`'s frames hold
 * @property {(space: number) => number} heldByOthers  {@internal} the pages every other space's
 *     frames hold: a walk of the spaces' words, on a slow path only
 * @property {() => number} share  the account's pages over the spaces open now, rounded down
 * @property {() => number} roomSeen  {@internal} the room bell's count, before a wait on it
 * @property {(seen: number, timeoutMs: number) => boolean} waitRoom  waits until the room
 *     bell moves from `seen` (a space gave pages for the demand) or `timeoutMs` passed:
 *     whether it moved. Serves meanwhile, as every wait of Cellar does
 * @property {() => void} ringRoom  pages were given for the demand: its sleepers woken
 * @property {(page: number) => number} takerOf  {@internal} the opening that took `page` and has
 *     not placed it; 0 for a page placed or free
 * @property {(page: number) => boolean} withheld  {@internal} whether page `page` is no taker's to
 *     have by itself now: taken, or free in the run kept for whoever asked it
 * @property {(page: number) => boolean} taken
 * @property {() => number} free  how many pages are free to this thread, the room's not counted,
 *     nor those owed to takers that wait before it (`withRoom`)
 * @property {() => string} stands  in words, who waits for pages now, the oldest first, whose the
 *     pages are, and each space's pins and put-outs: for a report, of any thread's. A walk of the
 *     pages, so not for a timer
 * @property {() => { touched: number, touchedFree: number, roomTouched: number,
 *     lockedBy: number, locksBroken: number, reclaimed: number,
 *     unplaced: number, demand: number, spaces: number, held: number, committed: number,
 *     limit: number, floor: number, cached: number,
 *     heldBack: number,
 *     letOut: { cause: typeof LET_OUT[number], fromS: number, pages: number }[],
 *     floorLacks: number, floorStops: number,
 *     runsGaveWay: number, runsOverdue: number,
 *     longWaits: { times: number, ms: number, longest: { ms: number, wanted: number,
 *     thread: number, heldBy: number } | null },
 *     refused: { times: number, by: string, wanted: number, committed: number, limit: number,
 *     taken: number, frames: number, others: number, spare: number, free: number,
 *     demand: number, word: string, cache: number, storage: number, memoryHeld: number,
 *     stays: number, unmarked: number } | null }} figures  the
 *     pages given ever, so held by the memory for good, and of them those free now, which cost
 *     nothing to take; the pages of the room charged ever; the grow
 *     lock's holder (0 for none), the locks broken and pages given back for openings gone,
 *     and the pages taken and not placed now - a count `gone` makes again while others may
 *     take pages, so off by the takes made meanwhile until the next `gone`; the spaces'
 *     demand, how many are open and the pages their frames hold; the frames charged and
 *     the limit
 * @property {number} id  this opening's id, its thread's identity's: what the host says gone
 * @property {import('./identity.js').Identity} identity  its thread's identity, which the
 *     primitives built on the pages (the frames) check and say gone through
 * @property {WebAssembly.Memory} memory  the memory the pages and their account are of
 * @property {number} at  the account's byte in the memory (`pagesAccountBytes({ count })` long)
 * @property {number} first  the first page handed out, a page number of the memory
 * @property {number} count  how many it has words for, the room's not counted: the RAM's and the
 *     window's
 * @property {number} homesAt  the first page of the homes of one space's frames, each frame's its
 *     number further, and `homes` how many: pages others take too, but where the space's program
 *     lies (`homesFor`) only as no other is free. None: `homes` 0
 * @property {number} homes
 * @property {(space: number) => boolean} holdHomes  the homes space `space`'s from now until it
 *     ends: false where another open space has them or there are none
 * @property {(space: number) => boolean} holdHome  in an account without homes: space `space`
 *     the one whose frames have the places best for them, until it ends; false where another open
 *     space is, or the account has homes
 * @property {(space: number) => boolean} homesHeld  whether space `space` has the homes
 * @property {() => number} windowPlace  {@internal} the place of the space whose frames have the
 *     homes, -1 for none
 * @property {(frames: number) => void} homesFor  the first `frames` homes are the program's from
 *     now on: others take them last, and the cache moves its bodies out as far as others are free
 * @property {(end: number) => boolean} reach  the memory grown to page `end`, not taken: whether it
 *     reaches there now
 * @property {(page: number, length?: number) => ({ page: number, given: number[] } | null)}
 *     takeHome  homes, by the space that has them alone: as `takeAt`, null where one is taken
 *     still or the RAM has no page more
 * @property {(page: number, length: number, ms: number, gently?: boolean) => void} clearHomes
 *     the cache's bodies
 *     moved out of the `length` pages from `page`, by the keeper, waited for up to `ms`: 0, asked
 *     for alone. `gently`: only those there is other room for, none let go of
 */

/**
 * Opens the account of pages `[first, first + count)` of `memory` and the `room`
 * pages after them, kept at byte `at` (`pagesAccountBytes({ count, spaces, room })`
 * long, outside those pages, in what the memory holds already). The memory may hold
 * fewer pages than that: it grows as pages past it are given, up to its maximum.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, first?: number, count: number,
 *     identity: import('./identity.js').Identity, spaces?: number, room?: number,
 *     homes?: { at: number, count: number }, watchLeft?: number, floored?: boolean,
 *     keepsBack?: boolean }} where
 *     `identity`: this thread's, whose fence every change checks; `spaces`: the spaces of
 *     frames (a process each) it keeps a word for, 64 by default, `room`: the pages of
 *     address room after its pages (0 by default), `homes`: which of
 *     them are the homes of one space's frames (`Pages.homes`), none by default, `watchLeft`:
 *     pages given back are watched for a late write (`left-pages.js`).
 *     All chosen when it is made - every opening of it says the same
 * @returns {Pages}
 */
export function openPages({ memory, at, first = 0, count, identity, spaces = SPACES, room = 0,
    homes = NO_HOMES, watchLeft = 0, floored = false, keepsBack = false })
{
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('pages: opened with no identity (identity.js\'s join)');
    }
    if (!(Number.isInteger(count) && count > 0 && Number.isInteger(first) && first >= 0
        && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && Number.isInteger(spaces) && spaces >= 1 && spaces <= SPACES_MOST
        && Number.isInteger(room) && room >= 0 && count + room < 2 ** 31
        && Number.isInteger(homes.at) && Number.isInteger(homes.count) && homes.count >= 0
        && (homes.count === 0 || (homes.at >= first
            && homes.at + homes.count <= first + count))))
    {
        throw new RangeError(`pages: ${count} pages from ${first} and ${room} of room, their`
            + ` account at ${at}, ${spaces} spaces`);
    }
    sharedOnly(memory.buffer, 'pages');
    // The pages and the room after them, one word and two bits each.
    const total = count + room;
    /** Where the homes begin among the pages, and end. */
    const homesLo = homes.count === 0 ? count : homes.at - first;
    const homesHi = homes.count === 0 ? count : homesLo + homes.count;
    /** The bits a page's index, or the count, takes in the word of a run's floor. */
    const floorBits = 32 - Math.clz32(count);
    /** The bits of `H_LEFT` below its round: a count of pages and its sign, `leftZero` for none. */
    const leftBits = floorBits + 1;
    const leftZero = 1 << floorBits;
    const roundsTold = 2 ** (31 - leftBits);
    const words = Math.ceil(total / 32);
    const accountEnd = at + pagesAccountBytes({ count, spaces, room });
    // The binding guard admits just one journal entry at a time.
    const H_RETURN = bindingJournal(spaces);
    const H_HERE = H_RETURN + 2;
    /** 1 while no page given before is free, or one looks: a page given back clears it. */
    const H_NONE_GIVEN = H_HERE + HERE * HERE_WORDS;
    const H_PLACES = H_NONE_GIVEN + 1;
    const H_LONG = H_PLACES + PLACES;
    const HEAD_WORDS = H_LONG + LONG_WORDS;
    /**
     * The epochs a word of a space goes by before they come round: a space is its word's
     * place and the epoch that word had as the space joined it (`epoch * spaces + place`),
     * so a call for a space ended - an end resumed, a repair late - never reaches the
     * space that joined the word next. Kept to an int32 with one more (a frames' head
     * records it so).
     */
    const epochs = Math.floor((2 ** 31 - 1) / spaces);
    /** Space `space`'s charge, after the spaces' words. @param {number} space */
    const chargeOf = space=>spaceWord(space) + spaces;
    /** Space `space`'s word's epoch, after the charges. @param {number} space */
    const epochOf = space=>spaceWord(space) + 2 * spaces;
    /** Where space `space`'s head lies, its place's word: a byte's quarter, plus one. @param {number} space */
    const headOf = space=>spaceWord(space) + 3 * spaces;
    /**
     * Whether space `space` has ended (`endSpace`): its word free, or another space's
     * since (its epoch moved on) - the one guard of every call that charges or holds it,
     * so none opens it again with a charge or a count, nor reaches the word's next space.
     *
     * @param {number} space
     */
    const ended = space=>Atomics.load(head, epochOf(space)) !== Math.floor(space / spaces)
        || Atomics.load(head, spaceWord(space)) === 0;
    /**
     * Space `space`'s count of pages held moved by `value` (or, `absolute`, its word
     * made `value`), unless it has ended: one compare-exchange against an end.
     *
     * @param {number} space @param {number} value @param {boolean} absolute
     */
    const holdSpace = (space, value, absolute)=>{
        // A count is an int32: a fraction or Infinity would be cut by the word.
        whole('pages', 'a count of pages held', value, -(2 ** 31), 2 ** 31 - 1);
        const word = spaceWord(space);
        for (let was = Atomics.load(head, word); !ended(space); was = Atomics.load(head, word))
        {
            const next = absolute ? value : was + value;
            // Only endSpace ends a space: a word of 1 is one that holds nothing.
            if (!(next >= 1 && next <= 2 ** 31 - 1))
            {
                throw new RangeError(`pages: space ${space} holds ${was - 1} pages, not`
                    + ` ${next - 1}: ${next < 1 ? 'more let go of than it held'
                        : 'past an int32'}`);
            }
            if (Atomics.compareExchange(head, word, was, next) === was)
            {
                return;
            }
        }
    };
    /** The account's charge: every space's, summed, one load a space. */
    const committed = ()=>{
        let sum = 0;
        for (let space = 0; space < spaces; space++)
        {
            sum += Atomics.load(head, H_SPACE_AT + spaces + space);
        }
        return sum;
    };
    /** A count of frames charged, checked an int32 of 0 or more. @param {number} frames */
    const framesWhole = frames=>whole('pages', 'a count of frames', frames, 0, 2 ** 31 - 1);
    /**
     * `mark`, a placed page's word for whose it is (`placed`, `retake`), checked an
     * int32 of -2 or less: past that it would wrap to a taker's id in the word; and no
     * lower than `MARK_MOST`'s, below which a word names a space's frame.
     *
     * @param {number} mark
     */
    const markWord = mark=>-whole('pages', 'a mark\'s size', -mark, 2, MARK_MOST);
    /**
     * Space `space`'s word, the space checked whole and one of this account's: one
     * past them would write into the bit sets and the takers.
     *
     * @param {number} space
     */
    const spaceWord = space=>H_SPACE_AT
        + whole('pages', 'a space', space, 0, epochs * spaces - 1) % spaces;
    if (!reaches(memory, accountEnd))
    {
        throw new RangeError('pages: the memory does not hold the account');
    }
    if (at < (first + total) * PAGE_BYTES && accountEnd > first * PAGE_BYTES)
    {
        throw new RangeError('pages: the account lies in the pages it hands out');
    }
    const buffer = bufferReaching(memory, accountEnd);
    const head = new Int32Array(buffer, at, HEAD_WORDS);
    // The account says how many pages it is of: one opened by another thread with
    // another count would read the bits of other pages.
    const tag = Atomics.compareExchange(head, H_SPACES, 0, PAGES_LAYOUT + spaces);
    if (tag !== 0 && tag !== PAGES_LAYOUT + spaces)
    {
        const saidSpaces = tag - PAGES_LAYOUT;
        if (saidSpaces < 1 || saidSpaces > SPACES_MOST)
        {
            throw new WrongLayout('pages', { at });
        }
        throw new RangeError(`pages: the account at ${at} has words for ${saidSpaces} spaces,`
            + ` not ${spaces}`);
    }
    const said = Atomics.compareExchange(head, H_COUNT, 0, count);
    // The room 1 more, so an account of none says so too.
    const saidRoom = Atomics.compareExchange(head, H_ROOM_PAGES, 0, room + 1);
    if (said !== 0 && said !== count)
    {
        throw new RangeError(`pages: the account at ${at} is of ${said} pages, not ${count}`);
    }
    const saidAt = Atomics.compareExchange(head, H_HOMES_AT, 0, homesLo + 1);
    const saidHomes = Atomics.compareExchange(head, H_HOMES, 0, homes.count + 1);
    if ((saidAt !== 0 && saidAt !== homesLo + 1)
        || (saidHomes !== 0 && saidHomes !== homes.count + 1))
    {
        throw new RangeError(`pages: the account at ${at} has ${saidHomes - 1} homes from page`
            + ` ${saidAt - 1 + first}, not ${homes.count} from ${homesLo + first}`);
    }
    if (saidRoom !== 0 && saidRoom !== room + 1)
    {
        throw new RangeError(`pages: the account at ${at} has ${saidRoom - 1} pages of room,`
            + ` not ${room}`);
    }
    const used = new Int32Array(buffer, at + HEAD_WORDS * 4, words);
    const once = new Int32Array(buffer, at + (HEAD_WORDS + words) * 4, words);
    /** Those given once that were zeroed since, none of them written after: free, all of them. */
    const zeroed = new Int32Array(buffer, at + (HEAD_WORDS + 2 * words) * 4, words);
    /**
     * Each page's word: 0 free, its taker's id while not placed, PLACED (-1) or an
     * owner's mark (-2 or less: whose placed page it is) once placed.
     */
    const takers = new Int32Array(buffer, at + (HEAD_WORDS + 3 * words) * 4, total);
    /**
     * Each room page's word: `CHARGED` while it is (`H_CHARGED`), and `TOUCHED` from its first
     * charge on, for good: the memory never lets go of a page written.
     */
    const charges = new Int32Array(buffer, at + (HEAD_WORDS + 3 * words + total) * 4,
        room);
    const id = identity.id;
    /** Whether pages free by their words may be owed to charges. */
    const owing = room > 0 || floored || keepsBack;
    let closed = false;
    /**
     * This opening's way to put out frames of any space for a take refused (`giveBy`):
     * a thread with a page file has one, and `withRoom` uses it before it waits.
     *
     * @typedef {((wanted: number, run: ReturnType<Pages['run']>) => string | number) | null} Giver
     * @type {Giver}
     */
    let giver = null;
    /** What this thread does for others at each look of a wait (`settledBy`). @type {(() => boolean) | null} */
    let settles = null;
    /** It is at it: a wait it comes to asks it nothing. */
    let settling = false;
    /** Whether a reader has pages of this thread's still, by its word. */
    const outStill = ()=>{
        if (settles === null || settling)
        {
            return false;
        }
        settling = true;
        try
        {
            return settles();
        }
        finally
        {
            settling = false;
        }
    };
    /** The one of a space of this thread's, and the one it has without any (`giveOver`). */
    let ownGiver = /** @type {Giver} */ (null);
    let spacelessGiver = /** @type {Giver} */ (null);
    /**
     * What answers the want on this thread where the keeper is here (`onWanted`'s `inWait`):
     * a wait asks it itself, as it does this thread's frames (`giver`). The servers of a
     * thread's waits do not run in a wait made inside one of them, and nobody else can
     * have a keeper give while its own thread waits.
     *
     * @type {(() => void) | null}
     */
    let keeperHere = null;
    /** The want `keeperHere` answered last (`H_WANTS`). */
    let answeredWant = 0;
    const askKeeperHere = ()=>{
        if (keeperHere !== null)
        {
            const want = Atomics.load(head, H_WANTS);
            if (want !== answeredWant)
            {
                answeredWant = want;
                keeperHere();
            }
        }
    };
    /** The name's mark of a page placed with `mark` (`nameBy`). @type {(mark: number) => number} */
    let nameOf = ()=>0;
    /** How often this opening rang the room bell. */
    let rungHere = 0;
    /** The ticket this opening takes by now: a waiting taker's in its own look, else 0. */
    let turn = 0;
    /** Whether the take under way said its pages need not be one after another (`apart`). */
    let takesApart = false;
    /**
     * Whether this thread is inside a section of a space, by the space's opening here
     * (`insideBy`): what waits for that section to end cannot come while this thread waits.
     *
     * @type {Map<object, { place: number, inside: () => boolean, heldBy: () => number[] }>}
     */
    const sections = new Map();
    /**
     * Head word `word` lowered by `by`, never past 0: how much.
     *
     * @param {number} word @param {number} by
     */
    const lower = (word, by)=>{
        if (!(by > 0))
        {
            return 0;
        }
        for (let was = Atomics.load(head, word); was > 0; was = Atomics.load(head, word))
        {
            const taken = Math.min(was, by);
            if (Atomics.compareExchange(head, word, was, was - taken) === was)
            {
                return taken;
            }
        }
        return 0;
    };
    /** Its fence, then whether this opening was closed: every call's first. */
    const check = ()=>{
        identity.check();
        if (closed)
        {
            throw new Error('pages: this opening is closed');
        }
    };
    /** @param {number} index */
    const setBit = index=>{
        Atomics.or(used, index >>> 5, 1 << (index & 31));
    };
    /** @param {number} index */
    const clearBit = index=>{
        Atomics.and(used, index >>> 5, ~(1 << (index & 31)));
        // Read plain, as every give pays for it: one missed leaves its page to a later take.
        if (head[H_NONE_GIVEN] !== 0)
        {
            Atomics.store(head, H_NONE_GIVEN, 0);
        }
    };
    /**
     * The hint of page `index` set by one that did not take it in its word's step
     * - a taker that lost the page, a rebuild after `gone`: the word looked at
     * again after, and the bit cleared where it is free. A bit wrongly clear only
     * costs a look (whoever claims it loses its word's step and mends it); a bit
     * wrongly set hides a free page for good, so only the winner of a word's step
     * sets one without looking again.
     *
     * @param {number} index
     */
    const mend = index=>{
        setBit(index);
        if (Atomics.load(takers, index) === 0)
        {
            clearBit(index);
        }
    };
    /**
     * Takes page `index` (from `first`) where it is free, this opening its taker, in
     * its word's one step: whether it was. Its bit set after; where the page was
     * taken already and its bit said free, mended by this look.
     *
     * @param {number} index
     */
    const claim = index=>{
        if (Atomics.compareExchange(takers, index, 0, id) !== 0)
        {
            mend(index);
            return false;
        }
        setBit(index);
        return true;
    };
    /**
     * A page this opening claimed, free again. What is left is raised for it only where it was
     * lowered (`counted`, by `mayKeep`): a run given up part way claimed pages it had not.
     *
     * @param {number} index @param {boolean} counted
     */
    const unclaim = (index, counted)=>{
        noteLeft();
        if (Atomics.compareExchange(takers, index, id, 0) === id)
        {
            clearBit(index);
            counted && raiseLeft();
        }
    };
    /** The run's counts of pages signed, looked at and found written (`watchLeft`, their place). */
    const watch = watchLeft > 0 ? new Int32Array(bufferReaching(memory,
        watchLeft + WATCH_BYTES), watchLeft, WATCH_BYTES / 4) : null;
    /** The words of page `index` (`watchLeft`). @param {number} index */
    const wordsOf = index=>{
        const byte = (first + index) * PAGE_BYTES;
        memoryBytes = viewReaching(memoryBytes, memory, byte + PAGE_BYTES);
        return new Int32Array(memoryBytes.buffer, byte, PAGE_BYTES / 4);
    };
    /** Marks `index` given once (charged, in the room): whether it was before. @param {number} index */
    const givenOnce = index=>{
        const bit = 1 << (index & 31);
        const was = (Atomics.or(once, index >>> 5, bit) & bit) !== 0;
        if (was && watch !== null)
        {
            isSigned(wordsOf(index)) && Atomics.add(watch, 1, 1);
            const late = lateWriteOf(wordsOf(index), first + index, Date.now());
            if (late !== null)
            {
                Atomics.add(watch, 2, 1);
                console.error(`${late}; found by opening ${id}`);
            }
        }
        return was;
    };
    /**
     * Whether page `index`, claimed by this opening and given before, was zeroed since; its mark
     * is off after, whatever becomes of the take.
     *
     * @param {number} index
     */
    const tookZeroed = index=>{
        const bit = 1 << (index & 31);
        return (Atomics.load(zeroed, index >>> 5) & bit) !== 0
            && (Atomics.and(zeroed, index >>> 5, ~bit) & bit) !== 0;
    };
    /** Whether `index` was given once (charged, in the room). @param {number} index */
    const wasGiven = index=>(Atomics.load(once, index >>> 5) & 1 << (index & 31)) !== 0;
    /** The memory's bytes as far as a reservation last zeroed (`viewReaching`). */
    let memoryBytes = new Uint8Array(bufferTo(memory, 0));
    // The run kept for its asker, read once by a take (`readKept`): indices
    // `[keptFrom, keptTo)`, none where they are equal. No object a take.
    let keptFrom = 0;
    let keptTo = 0;
    const readKept = ()=>{
        const chosen = Atomics.load(head, H_RUN_AT);
        keptFrom = chosen - 1;
        // Let go of between the two loads: no length, nothing kept.
        keptTo = chosen === 0 ? keptFrom : keptFrom + Math.max(0, Atomics.load(head, H_RUN));
        // Kept past its bound, by an asker that does not take it: let go of here, so
        // its pages are no one's withheld.
        if (keptTo > keptFrom && overdue())
        {
            letGoRun(Atomics.load(head, H_RUN_GEN)) && Atomics.add(head, H_OVERDUE, 1);
            keptTo = keptFrom;
        }
    };
    /** The want rose: the giver that is no space woken to answer it (`onWanted`). Which it is. */
    const wanting = ()=>{
        const want = Atomics.add(head, H_WANTS, 1) + 1 | 0;
        Atomics.notify(head, H_WANTS);
        return want;
    };
    /**
     * Whether the run asked is older than `ROOM_MS`, on the one clock of every thread, and
     * its asker does not wait for it: one that waits keeps its run however slow it is made.
     * `Date.now()`, though it may be set: `performance.timeOrigin + performance.now()` is no one
     * clock: in Chromium a worker made after the clock was set is that far from its page for good.
     */
    const overdue = ()=>((Date.now() | 0) - Atomics.load(head, H_RUN_SINCE) | 0) > ROOM_MS
        && waitsForRun(Atomics.load(head, H_RUN_BY)) < 0;
    /** The word of place `place` of the table of who waits. @param {number} place */
    const hereAt = place=>H_HERE + place * HERE_WORDS;
    /**
     * Whether any taker waits: one plain read, all that a take or a give pays where none
     * does. A read a moment old costs a taker its turn once, or a ring its next look makes good.
     */
    const anyWaits = ()=>(head[H_WAITERS] & WAITERS_MASK) !== 0;
    /** The places that wait for one page (`one`), or for any number. @param {boolean} one */
    const waitersOf = one=>{
        let waiting = 0;
        for (let place = 0; place < HERE; place++)
        {
            const wants = Atomics.load(head, hereAt(place) + 1) === 0 ? 0
                : Atomics.load(head, hereAt(place) + 2);
            waiting += one && wants > 1 ? Atomics.load(head, hereAt(place) + H_LACK)
                : (one ? wants === 1 : wants > 0) ? 1 : 0;
        }
        return waiting;
    };
    /** `H_WAITERS` made again from the table, after each change of it. */
    const recount = ()=>{
        for (;;)
        {
            const was = Atomics.load(head, H_WAITERS);
            const next = ((was & ~WAITERS_MASK) + WAITERS_MASK + 1) | waitersOf(false);
            if (Atomics.compareExchange(head, H_WAITERS, was, next) === was)
            {
                return;
            }
        }
    };
    /**
     * A place of the table taken for `wants` pages: the place, -1 where
     * every one is taken. The ticket is stored last, so no place is read half written.
     *
     * @param {number} wants @param {number} [was]  the ticket it comes with, 0 for a new one
     */
    const comeHere = (wants, was = 0)=>{
        for (let place = 0; place < HERE; place++)
        {
            const entry = hereAt(place);
            const who = Atomics.load(head, entry);
            // One a thread took after it was said gone is nobody's: taken over.
            if ((who === 0 || identity.identities.freed(who))
                && Atomics.compareExchange(head, entry, who, id) === who)
            {
                Atomics.store(head, entry + 1, 0);
                Atomics.store(head, entry + 2, wants);
                Atomics.store(head, entry + 3, 0);
                Atomics.store(head, entry + H_HELD, 0);
                Atomics.store(head, entry + H_LACK, 0);
                sayInside(entry);
                let ticket = was;
                while (ticket === 0)
                {
                    ticket = (Atomics.add(head, H_TICKET, 1) + 1) | 0;
                }
                Atomics.store(head, entry + 1, ticket);
                recount();
                return place;
            }
        }
        return -1;
    };
    /**
     * Place `place` of the table, `who`'s, let go of, the takers' part of the demand kept to
     * them. Nothing where it is another's by now: this thread was said gone meanwhile.
     *
     * @param {number} place @param {number} who
     */
    const leaveHere = (place, who)=>{
        const entry = hereAt(place);
        if (Atomics.load(head, entry) !== who)
        {
            return;
        }
        Atomics.store(head, entry + 1, 0);
        Atomics.store(head, entry, 0);
        recount();
        wantNoMore();
    };
    /**
     * The takers' part of the demand made as many as wait for a page: a giver takes a
     * want off as it gives, and the page may have gone to another taker.
     */
    const wantStill = ()=>{
        for (;;)
        {
            const was = Atomics.load(head, H_TAKERS);
            if (was >= waitersOf(true))
            {
                return;
            }
            // The demand first: the takers' part is never more than it.
            Atomics.add(head, H_DEMAND, 1);
            if (Atomics.compareExchange(head, H_TAKERS, was, was + 1) === was)
            {
                wanting();
            }
            else
            {
                lower(H_DEMAND, 1);
            }
        }
    };
    /** The takers' part of the demand past those that wait taken off, never another's want. */
    const wantNoMore = ()=>{
        for (;;)
        {
            const was = Atomics.load(head, H_TAKERS);
            if (was <= waitersOf(true))
            {
                return;
            }
            if (Atomics.compareExchange(head, H_TAKERS, was, was - 1) === was)
            {
                lower(H_DEMAND, 1);
            }
        }
    };
    /**
     * How many takers of other live threads wait before this one, for one page each or
     * (`runs`) for a run: all of them where this opening waits for nothing itself.
     *
     * @param {boolean} runs
     * @param {boolean} [inside]  only those inside a section, as this one is: the others hold
     *     up nobody as they wait, and let these go first
     */
    const before = (runs, inside = false)=>{
        let older = 0;
        for (let place = 0; place < HERE; place++)
        {
            const entry = hereAt(place);
            const ticket = Atomics.load(head, entry + 1);
            const wants = Atomics.load(head, entry + 2);
            const who = Atomics.load(head, entry);
            older += ticket !== 0 && (runs ? wants > 1 : wants === 1) && who !== id && who !== 0
                && (!inside || Atomics.load(head, entry + H_INSIDE) !== 0)
                && (turn === 0 || (ticket - turn | 0) < 0) && identity.identities.live(who) ? 1 : 0;
        }
        return older;
    };
    /** Whether this thread is inside a section of any space now. */
    const insideAny = ()=>{
        for (const one of sections.values())
        {
            if (one.inside())
            {
                return true;
            }
        }
        return false;
    };
    /**
     * The spaces this thread is inside sections of now, their places and 1 more, written to its
     * place of the table: 0 after the last, -1 for each where they are more than `INSIDE_MOST`.
     *
     * @param {number} entry
     */
    const sayInside = entry=>{
        let found = 0;
        for (const one of sections.values())
        {
            let known = !one.inside();
            for (let n = 0; n < found && !known; n++)
            {
                known = Atomics.load(head, entry + H_INSIDE + n) === one.place + 1;
            }
            if (!known && found < INSIDE_MOST)
            {
                Atomics.store(head, entry + H_INSIDE + found, one.place + 1);
            }
            found += known ? 0 : 1;
            if (found > INSIDE_MOST)
            {
                break;
            }
        }
        for (let n = found > INSIDE_MOST ? 0 : found; n < INSIDE_MOST; n++)
        {
            Atomics.store(head, entry + H_INSIDE + n, found > INSIDE_MOST ? -1 : 0);
        }
    };
    /**
     * What the other live takers that wait said of where they are inside, as last looked at.
     *
     * @type {number[]}
     */
    const waitedAt = [];
    let waitedCount = 0;
    /** This thread's own waits under way, one inside another. */
    let waits = 0;
    /** This thread's place of the table, in the wait under way; -1 for none. */
    let herePlace = -1;
    /** Whether the look under way found nothing but frames held up by takers that wait. */
    let heldNow = false;
    /** Whether it is of a taker of a run. */
    let rowNow = false;
    /**
     * This thread's taker said held up or not: the others look again where it is newly.
     *
     * @param {number} held
     */
    const sayHeld = held=>{
        if (herePlace >= 0 && Atomics.exchange(head, hereAt(herePlace) + H_HELD, held) !== held
            && held === 1)
        {
            self.ringRoom();
        }
    };
    /**
     * Whether nothing any taker inside a section waits for can come: each of them is held up
     * by the others. Where one is not, it has its pages, leaves, and lets the others go on.
     * Of a circle each is refused but the oldest, which has what they leave; the taker of a run
     * always, as others may wait for the one slot it has.
     */
    const circled = ()=>{
        let older = rowNow;
        // Only this thread's own frames in the way: nobody else's end lets them go.
        let others = waitedCount === 0;
        for (let place = 0; place < HERE; place++)
        {
            const entry = hereAt(place);
            const ticket = Atomics.load(head, entry + 1);
            const who = Atomics.load(head, entry);
            if (ticket !== 0 && who !== id && who !== 0
                && Atomics.load(head, entry + H_INSIDE) !== 0 && identity.identities.live(who))
            {
                if (Atomics.load(head, entry + H_HELD) === 0)
                {
                    return false;
                }
                others = true;
                older ||= (ticket - turn | 0) < 0;
            }
        }
        // Those seen at the look have theirs by now: looked again.
        return others && older;
    };
    /**
     * Where in the table the live thread of `opening` waits for a run, -1 where it does not.
     *
     * @param {number} opening
     */
    const waitsForRun = opening=>{
        for (let place = 0; place < HERE; place++)
        {
            const entry = hereAt(place);
            if (opening !== 0 && Atomics.load(head, entry) === opening
                && Atomics.load(head, entry + 1) !== 0 && Atomics.load(head, entry + 2) > 1)
            {
                return identity.identities.live(opening) ? entry : -1;
            }
        }
        return -1;
    };
    /** Whether `length` pages may be taken past those owed to the takers before this one. @param {number} length */
    const spared = length=>{
        const others = length - ofFloor(length);
        return (others === 0 && length > 0) || freeNow() - before(false) >= others;
    };
    /**
     * The run just claimed, or null, given back, where another took pages meanwhile and
     * one owed to a taker that waits is among these.
     *
     * @template {{ page: number, given: unknown } | null} T
     * @param {T} run @param {number} length @returns {T | null}
     */
    const pastWaiters = (run, length)=>{
        if (run === null || spared(0) || (ofCache() && ownTaken === length))
        {
            return run;
        }
        ofCache() && refloor(H_CACHED, -length);
        for (let index = run.page - first; index < run.page - first + length; index++)
        {
            unclaim(index, true);
        }
        self.ringRoom();
        return null;
    };
    /** What a give read before it freed a page: whether any was charged, the word, the counts made. */
    let leftNoted = false;
    let leftWas = 0;
    let roundsWas = 0;
    const noteLeft = ()=>{
        // A bare read: one charged since is not seen, and raised for by its own count.
        leftNoted = head[H_CHARGED] !== 0;
        if (leftNoted)
        {
            leftWas = Atomics.load(head, H_LEFT);
            roundsWas = Atomics.load(head, H_ROUNDS);
        }
    };
    /** What may be taken yet, of a word of `H_LEFT`. @param {number} word */
    const leftOf = word=>(word & (1 << leftBits) - 1) - leftZero;
    /** The page given since `noteLeft` may be taken again: said in the round read there alone. */
    const raiseLeft = ()=>{
        if (!leftNoted)
        {
            return;
        }
        for (;;)
        {
            const was = Atomics.load(head, H_LEFT);
            if (was >>> leftBits !== leftWas >>> leftBits
                || (Atomics.load(head, H_ROUNDS) - roundsWas | 0) >= roundsTold
                || Atomics.compareExchange(head, H_LEFT, was, was + 1) === was)
            {
                return;
            }
        }
    };
    /** `H_LEFT` lowered by `by` pages: what is left. @param {number} by */
    const lowerLeft = by=>{
        for (;;)
        {
            const was = Atomics.load(head, H_LEFT);
            const left = Math.max(-leftZero, leftOf(was) - by);
            if (Atomics.compareExchange(head, H_LEFT, was, was - leftOf(was) + left) === was)
            {
                return left;
            }
        }
    };
    /**
     * What may be taken yet counted from the pages' words, for the next round: made again where
     * a take or a give changed the word meanwhile, as it may have seen the page of the one or
     * the other and not. Under the account's lock.
     */
    const countLeft = ()=>{
        for (;;)
        {
            const was = Atomics.load(head, H_LEFT);
            readKept();
            let kept = 0;
            for (let index = keptFrom; index < keptTo; index++)
            {
                kept += Atomics.load(takers, index) === 0 ? 1 : 0;
            }
            const left = freeNow() + kept;
            Atomics.add(head, H_ROUNDS, 1);
            if (Atomics.compareExchange(head, H_LEFT, was,
                ((was >>> leftBits) + 1 << leftBits) + leftZero + left) === was)
            {
                return left;
            }
        }
    };
    /** `pages` held back let out for cause `cause`, noted. @param {number} cause @param {number} pages */
    const noteOut = (cause, pages)=>{
        const half = Math.floor(((Date.now() | 0) - Atomics.load(head, H_MADE) >>> 0) / 30_000);
        lockAccount();
        const held = Atomics.load(head, H_LET_OUT);
        const word = half * 4 + cause;
        let entry = 0;
        while (entry < held && Atomics.load(head, H_LET_OUT + 1 + 2 * entry) !== word)
        {
            entry++;
        }
        entry = Math.min(entry, LET_OUT_MOST - 1);
        if (entry === held)
        {
            Atomics.store(head, H_LET_OUT + 1 + 2 * entry, word);
            Atomics.store(head, H_LET_OUT, held + 1);
        }
        Atomics.add(head, H_LET_OUT + 2 + 2 * entry, pages);
        unlockOwned(head, H_LOCK, identity);
    };
    const letOutNow = ()=>Array.from({ length: Atomics.load(head, H_LET_OUT) }, (_, entry)=>{
        const word = Atomics.load(head, H_LET_OUT + 1 + 2 * entry);
        return { cause: LET_OUT[word & 3], fromS: (word >>> 2) * 30,
            pages: Atomics.load(head, H_LET_OUT + 2 + 2 * entry) };
    });
    /** The pages the cache lacks of its floor. */
    const lackNow = ()=>Math.max(0, Atomics.load(head, H_FLOOR) - Atomics.load(head, H_CACHED));
    /**
     * `H_FLOOR`, `H_CACHED` or `H_BACK` changed by `by`, and what is charged for the pages the
     * cache lacks and those held back with it.
     *
     * @param {number} word @param {number} by
     */
    const refloor = (word, by)=>{
        lockAccount();
        try
        {
            const was = lackNow() + Atomics.load(head, H_BACK);
            Atomics.store(head, word, Math.max(0, Atomics.load(head, word) + by));
            const lacks = lackNow() + Atomics.load(head, H_BACK) - was;
            if (lacks !== 0)
            {
                Atomics.add(head, H_CHARGED, lacks);
                countLeft();
            }
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /**
     * Whether the `length` pages just claimed may be kept: no charge needs one. Where the word
     * says no, by a count: one made since by another serves.
     *
     * @param {number} length
     */
    const mayKeep = length=>{
        if (Atomics.load(head, H_CHARGED) === 0 || lowerLeft(length) >= 0)
        {
            return true;
        }
        lockAccount();
        try
        {
            return leftOf(Atomics.load(head, H_LEFT)) >= 0 || countLeft() >= 0;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /** Said round a take of the cache's own (`Pages.cacheTakes`). */
    let cacheTakes = false;
    /** Whether the take under way is the cache's, in an account with a floor for it. */
    const ofCache = ()=>floored && cacheTakes;
    /** How many of the `length` pages this take asks are the floor's, its own. @param {number} length */
    const ofFloor = length=>(ofCache() ? Math.min(length, lackNow()) : 0);
    /** Of the pages the cache claimed last, those that were its floor's: owed to no one. */
    let ownTaken = 0;
    /**
     * `mayKeep` of the cache's: its `length` pages claimed are off what is kept of its floor only
     * now, under the lock. Taken off before the claim, they were for a moment anyone's: a program
     * had one, and the account was one below nothing from then on.
     *
     * @param {number} length
     */
    const keepOfFloor = length=>{
        ownTaken = ofFloor(length);
        if (ownTaken === 0 && !mayKeep(length))
        {
            return false;
        }
        // Counted again there with any of them the floor's.
        refloor(H_CACHED, length);
        if (ownTaken === 0 || ownTaken === length || leftOf(Atomics.load(head, H_LEFT)) >= 0)
        {
            return true;
        }
        refloor(H_CACHED, -length);
        return false;
    };
    /**
     * Whether charges leave fewer than `length` pages, asked before any is claimed: only where
     * the word says so, or a run is kept, whose pages it counts too.
     *
     * @param {number} length
     */
    const chargesNeed = length=>{
        const others = length - ofFloor(length);
        if (others === 0 || head[H_CHARGED] === 0
            || (keptTo <= keptFrom && leftOf(Atomics.load(head, H_LEFT)) >= others))
        {
            return false;
        }
        const free = freeNow();
        if (free >= others)
        {
            return false;
        }
        floored && free + lackNow() >= others && Atomics.add(head, H_FLOOR_STOPS, 1);
        return true;
    };
    /** The pages somebody took, and those a charge needs: counted by the word, 32 pages each. */
    const takenNow = ()=>{
        let taken = Atomics.load(head, H_CHARGED);
        // The pages' words only: the room after them is no take's.
        for (let word = 0; word << 5 < count; word++)
        {
            const past = count - (word << 5);
            taken += bitsOf(Atomics.load(used, word) & (past >= 32 ? -1 : (1 << past) - 1));
        }
        return taken;
    };
    /**
     * The frames the commit limit may hold now: the limit less the pages the run holds for
     * itself - taken, no space's frames, and none the keeper says may leave (`spare`) - and,
     * where a page file is counted in it, less `SWAPPED` for frames to change places.
     *
     * @param {number} limitNow @param {number} taking  pages its asker took for the frames it
     *     charges, no space's yet; another thread's are counted for the run's a moment
     * @param {number} [taken]  the pages taken and no space's: by the words that count them, by
     *     default, which count those a space gave back that wait for its readers for the run's
     */
    const framesMost = (limitNow, taking, taken = takenNow() - self.heldByOthers(-1))=>{
        // Those held back are the frames' when they need them.
        const own = taken - Atomics.load(head, H_BACK) - self.spare() - taking;
        return Math.max(0, limitNow - Math.max(0, own) - (limitNow > count ? SWAPPED : 0));
    };
    /**
     * The pages taken that are no space's, and those a charge needs, each asked whose it is: one a
     * space gave back that waits for the readers inside is that space's by its word till it is
     * free, so it is none of them. A look at every page: only where the count by words refuses.
     */
    const takenByOthers = ()=>{
        let taken = Atomics.load(head, H_CHARGED);
        for (let index = 0; index < count; index++)
        {
            const word = Atomics.load(takers, index);
            taken += word === 0 || word === RETURNING || isFramed(word) ? 0 : 1;
        }
        return taken;
    };
    /** The pages nobody took and no charge needs, less those of the run kept: below 0 with it. */
    const freeNow = ()=>{
        let taken = takenNow();
        // The run kept is free for its asker alone.
        readKept();
        for (let index = keptFrom; index < keptTo; index++)
        {
            taken += Atomics.load(takers, index) === 0 ? 1 : 0;
        }
        return count - taken;
    };
    /**
     * How the pages lie, for a run refused: those of others than the frames, in how many
     * stretches, and the longest stretch with none of them. As long as the run, and it is frames
     * that keep it from being made; shorter, and it is what was placed.
     */
    const lieSaid = ()=>{
        let free = 0;
        let framed = 0;
        let stretches = 0;
        let longest = 0;
        for (let index = 0, since = 0, others = false; index < count; index++)
        {
            const word = Atomics.load(takers, index);
            const open = word === 0 || word === RETURNING;
            free += open ? 1 : 0;
            framed += !open && isFramed(word) ? 1 : 0;
            if (open || isFramed(word))
            {
                others = false;
                longest = Math.max(longest, ++since);
                continue;
            }
            stretches += others ? 0 : 1;
            others = true;
            since = 0;
        }
        return `. Of ${count} pages ${free} free, ${framed} the frames' and ${count - free
            - framed} others' in ${stretches} stretches, the longest without others' ${longest}`;
    };
    /**
     * The bits of hint word `word` the run kept covers, to be read as taken: a take
     * passes them as it passes pages taken.
     *
     * @param {number} word
     */
    const keptBits = word=>{
        const lo = Math.max(keptFrom, word << 5);
        const hi = Math.min(keptTo, (word + 1) << 5);
        return lo >= hi ? 0 : (hi - lo === 32 ? -1 : (1 << (hi - lo)) - 1) << (lo & 31);
    };
    /** The longest free run `roomIn` or `highestRun` met in its last walk, one kept not free. */
    let longestSeen = 0;
    /**
     * Where the run of pages alike that ends at index `end` starts: free ones for `skip` 0,
     * taken ones for -1, by the hint words with the run kept as taken.
     *
     * @param {number} end @param {number} skip
     */
    const pastRun = (end, skip)=>{
        for (let index = end - 1; index >= 0; index = (index >>> 5 << 5) - 1)
        {
            const word = index >>> 5;
            const other = ((Atomics.load(used, word) | (keptTo > keptFrom ? keptBits(word) : 0))
                ^ skip) & -1 >>> 31 - (index & 31);
            if (other !== 0)
            {
                return (word << 5) + 32 - Math.clz32(other);
            }
        }
        return 0;
    };
    /** Whether `[start, start + length)` reaches into the run kept. @param {number} start @param {number} length */
    const intoKept = (start, length)=>start < keptTo && start + length > keptFrom;
    /**
     * The run asked let go of, where its generation is still `generation`: its
     * choice cleared before its length, so an ask after finds none; those that wait
     * for the ask to be let go of (another run) woken.
     *
     * @param {number} generation
     */
    const letGoRun = generation=>{
        const held = holdRun(generation);
        held && freeSlot();
        return held;
    };
    /** The slot this thread holds, or one gone held, made free: its choice first. */
    const freeSlot = ()=>{
        Atomics.store(head, H_RUN_AT, 0);
        Atomics.store(head, H_RUN_BY, 0);
        Atomics.store(head, H_RUN, 0);
        self.ringRoom();
    };
    /**
     * The slot of the run of `generation` held (this id, negated), by one thread: false where
     * that run is gone, and where its generation moved on (an ask after, of the same length)
     * it is put back.
     *
     * @param {number} generation
     */
    const holdRun = generation=>{
        const length = Atomics.load(head, H_RUN);
        if (length <= 0 || Atomics.load(head, H_RUN_GEN) !== generation
            || Atomics.compareExchange(head, H_RUN, length, -id) !== length)
        {
            return false;
        }
        if (Atomics.load(head, H_RUN_GEN) !== generation)
        {
            Atomics.store(head, H_RUN, length);
            return false;
        }
        return true;
    };
    /**
     * Word `index` of the answers to the ask of `generation` changed by `op`: false, nothing
     * changed, where another ask has it by now.
     *
     * @param {number} index @param {number} bits  the word's own, below the generation's
     * @param {number} generation
     * @param {(was: number, by: number, most: number) => number} op @param {number} by
     */
    const sayRun = (index, bits, generation, op, by)=>{
        const own = (1 << bits) - 1;
        for (;;)
        {
            const was = Atomics.load(head, index);
            if ((was & ~own) !== generation << bits)
            {
                return false;
            }
            const next = (was & ~own) | op(was & own, by, own);
            if (Atomics.compareExchange(head, index, was, next) === was)
            {
                return true;
            }
        }
    };
    /**
     * Why the run of `generation` is refused, once every space that holds a page
     * refused it (`refuseRun`): `RUN_PINNED`, `RUN_APART` or both; 0 while one has
     * not. Each space refuses an ask once.
     *
     * @param {number} generation
     */
    const runRefusal = generation=>{
        const refusals = Atomics.load(head, H_RUN_REFUSED) & (1 << REFUSED_BITS) - 1;
        return Atomics.load(head, H_RUN_GEN) === generation && refusals > 0
            && refusals >= spacesHolding()
            ? Atomics.load(head, H_RUN_WHY) & (RUN_PINNED | RUN_APART | RUN_WAITED) : 0;
    };
    /** How many spaces of frames hold a page: those that answer a run. */
    const spacesHolding = ()=>{
        let holding = 0;
        for (let place = 0; place < spaces; place++)
        {
            holding += Atomics.load(head, H_SPACE_AT + place) > 1 ? 1 : 0;
        }
        return holding;
    };
    /**
     * The account's lock, where `opening` holds it, broken: fenced first, and waited
     * for while inside (a grow). The commit charge it may leave half moved is made
     * again by its frames' `gone` (`commitNow`), which alone knows the pages they
     * record: so no page is reclaimed here.
     *
     * @param {number} opening
     */
    const breakLock = opening=>{
        identity.identities.fence(opening);
        if (breakOwned(head, H_LOCK, opening, identity.identities))
        {
            Atomics.add(head, H_BROKEN, 1);
        }
    };
    /**
     * The account's lock taken, its holder's id in it: around a grow, or a change of
     * the commit charge, whose two words (the account's and a space's) move together.
     * A holder fenced or gone is broken free on the way (`breakLock`); no closure,
     * so a take makes nothing.
     */
    const lockAccount = ()=>{
        lockOwned(head, H_LOCK, identity, breakLock, 'pages');
    };
    /**
     * The places one space has at a time, space `space`'s from now until it ends: false where
     * another open space has them.
     *
     * @param {number} space
     */
    const holdPlaces = space=>{
        check();
        spaceWord(space);
        lockAccount();
        try
        {
            const held = Atomics.load(head, H_WINDOW) - 1;
            if (ended(space) || (held >= 0 && held !== space && !ended(held)))
            {
                return false;
            }
            if (held !== space)
            {
                // Another program's: how far that one reached says nothing of this.
                Atomics.store(head, H_EDGE, 0);
                Atomics.store(head, H_CLEARED, 0);
            }
            Atomics.store(head, H_WINDOW, space + 1);
            return true;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /**
     * The memory made to hold pages up to index `end` (exclusive), grown under the
     * account's lock so two threads growing at once grow it once: whether it holds them.
     *
     * @param {number} end
     */
    const holding = end=>{
        const bytes = (first + end) * PAGE_BYTES;
        if (reaches(memory, bytes))
        {
            return true;
        }
        lockAccount();
        try
        {
            // Its length asked anew: a stale one would grow it more than it needs.
            const short = bytes - lengthOf(memory);
            if (short > 0)
            {
                const least = Math.ceil(short / PAGE_BYTES);
                const left = first + count - lengthOf(memory) / PAGE_BYTES;
                try
                {
                    growMemory(memory, Math.max(least, Math.min(stepNow(), left)));
                }
                catch (e){
                    // No room for the step: what is needed, or refused as that is.
                    if (least >= Math.min(stepNow(), left))
                    {
                        throw e;
                    }
                    growMemory(memory, least);
                }
            }
            return true;
        }
        catch {
            return false;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /** Of the run last claimed, the pages given before that were zeroed since. */
    let zeroedOfRun = 0;
    /**
     * The `length` pages from index `start` claimed whole, the memory grown to them: the
     * run; null where one was taken (another thread's, meanwhile), false where the memory
     * would not grow or charges need them, those claimed given back either way.
     *
     * @param {number} start @param {number} length
     */
    const claimRun = (start, length)=>{
        let claimed = 0;
        /**
         * The run answered: until then every page claimed goes back, whatever throws (a
         * grow lock held, `LockHeld`), so a refused take holds none.
         *
         * @type {{ page: number, given: number[] } | null}
         */
        let run = null;
        let counted = false;
        try
        {
            while (claimed < length && claim(start + claimed))
            {
                claimed++;
            }
            if (!(claimed === length && holding(start + length)))
            {
                return claimed === length ? false : null;
            }
            counted = start < count;
            if (ofCache() ? !keepOfFloor(length) : counted && !mayKeep(length))
            {
                return false;
            }
            /** @type {number[]} */
            const given = [];
            zeroedOfRun = 0;
            for (let index = start; index < start + length; index++)
            {
                if (index < count)
                {
                    if (givenOnce(index))
                    {
                        if (tookZeroed(index))
                        {
                            zeroedOfRun++;
                        }
                        else
                        {
                            given.push(first + index);
                        }
                    }
                }
                // A room page charged under a reservation before: zeroed, then its bit
                // cleared, so one this stops between is zeroed by the next.
                else if (wasGiven(index))
                {
                    const byte = (first + index) * PAGE_BYTES;
                    memoryBytes = viewReaching(memoryBytes, memory, byte + PAGE_BYTES);
                    zero(memoryBytes, byte, PAGE_BYTES);
                    Atomics.and(once, index >>> 5, ~(1 << (index & 31)));
                }
            }
            run = { page: first + start, given };
            return run;
        }
        finally
        {
            if (run === null)
            {
                for (let index = start; index < start + claimed; index++)
                {
                    unclaim(index, counted);
                }
            }
        }
    };
    /**
     * The pages `opening` took and never placed given back, but those
     * `recorded` keeps (placed for it), and those a room page's charge names
     * (placed with its range's mark, as `charge` would have); the hints made again
     * from the words. How many went back.
     *
     * @param {number} opening @param {(page: number) => boolean | number} recorded
     */
    const reclaim = (opening, recorded)=>{
        // Its run asked, let go of: nobody takes it now.
        if (Atomics.load(head, H_RUN_BY) === opening)
        {
            letGoRun(Atomics.load(head, H_RUN_GEN));
        }
        // Ended as it asked or let go: the slot it held is nobody's.
        if (Atomics.load(head, H_RUN) === -opening)
        {
            freeSlot();
        }
        // What it waited for or was at work on, and what it said it may give.
        for (let place = 0; place < HERE; place++)
        {
            if (Atomics.load(head, hereAt(place)) === opening)
            {
                leaveHere(place, opening);
            }
        }
        const wasGiver = Atomics.compareExchange(head, H_GIVER, opening, 0) === opening;
        if (wasGiver)
        {
            Atomics.store(head, H_SPARE, 0);
            // The run it was making is made by nobody now.
            Atomics.and(head, H_RUN_WHY, ~RUN_KEEPING);
        }
        // Stopped between its place let go of and the count made.
        recount();
        wantNoMore();
        // An end gives back what the thread held, here and in what is built on the pages.
        self.step();
        self.ringRoom();
        let reclaimed = 0;
        for (let index = 0; index < total; index++)
        {
            const word = Atomics.load(takers, index);
            if (word === opening)
            {
                const kept = recorded(first + index);
                const placedAs = kept === true ? PLACED
                    : typeof kept === 'number' && isFramed(kept) ? kept : 0;
                if (Atomics.compareExchange(takers, index, opening, placedAs) === opening)
                {
                    reclaimed += placedAs === 0 ? 1 : 0;
                }
            }
            // The hint made again from the word.
            const now = Atomics.load(takers, index);
            if (now === 0)
            {
                clearBit(index);
            }
            else
            {
                mend(index);
            }
        }
        // One that ended as it charged or took: the charges from their words, what they leave
        // from the pages'.
        if (owing)
        {
            lockAccount();
            let charged = 0;
            for (let slot = 0; slot < room; slot++)
            {
                charged += Atomics.load(charges, slot) & CHARGED;
            }
            // The keeper's own thread gone, none of the cache's are held for it.
            wasGiver && Atomics.store(head, H_CACHED, 0);
            charged += lackNow() + Atomics.load(head, H_BACK);
            Atomics.store(head, H_CHARGED, charged);
            charged > 0 && countLeft();
            unlockOwned(head, H_LOCK, identity);
        }
        Atomics.add(head, H_RECLAIMED, reclaimed);
        return reclaimed;
    };
    /**
     * The lowest run of `length` free pages of index `[lo, hi)` whose first page is
     * a multiple of `unit`, claimed whole (`claimRun`); null where none is, or the
     * memory would not grow to it. A hint word is read once for the 32 pages it
     * holds: a word all free or all taken is passed whole.
     *
     * @param {number} lo @param {number} hi @param {number} length @param {number} unit
     */
    const lowestRun = (lo, hi, length, unit)=>{
        if (!(Number.isInteger(length) && length > 0))
        {
            throw new RangeError(`pages: a run of ${length}`);
        }
        readKept();
        const exact = keptTo - keptFrom === length;
        if (lo < count && !exact && chargesNeed(length))
        {
            return null;
        }
        // `[start, index)` is free so far; a run starts only where it is aligned.
        let start = aligned(lo, unit, first);
        let index = start;
        while (start + length <= hi)
        {
            index = Math.max(index, start);
            if (index - start >= length)
            {
                // Into the run kept: taken only as that run whole, its asker's take
                // or one of its length (which the asker then asks again for).
                if (intoKept(start, length) && !(exact && start === keptFrom))
                {
                    start = aligned(exact && start < keptFrom ? keptFrom : keptTo, unit, first);
                    index = start;
                    continue;
                }
                const run = claimRun(start, length);
                if (run !== null)
                {
                    if (run && exact && start === keptFrom)
                    {
                        letGoRun(Atomics.load(head, H_RUN_GEN));
                    }
                    return run || null;
                }
                // Taken meanwhile: its hint is mended, look again from the next.
                start = aligned(start + 1, unit, first);
                index = start;
                continue;
            }
            const word = index >>> 5;
            const value = Atomics.load(used, word);
            const end = Math.min(hi, (word + 1) << 5);
            if (value === 0)
            {
                index = Math.min(end, start + length);
            }
            else if (value === -1)
            {
                index = end;
                start = aligned(end, unit, first);
            }
            else
            {
                for (; index < end && index - start < length; index++)
                {
                    if ((value & (1 << (index & 31))) !== 0)
                    {
                        start = aligned(index + 1, unit, first);
                    }
                }
            }
        }
        return null;
    };
    /** The free pages below the homes. */
    const freeBelow = ()=>{
        let free = homesLo;
        for (let word = 0; word << 5 < homesLo; word++)
        {
            const past = homesLo - (word << 5);
            free -= bitsOf(Atomics.load(used, word) & (past >= 32 ? -1 : (1 << past) - 1));
        }
        return free;
    };
    /**
     * Where the highest of `length` pages free now lie, within `[lo, hi)` and on `unit`, -1 where
     * there are none: ranges begun one after another each have room above them to grow.
     *
     * @param {number} lo @param {number} hi @param {number} length @param {number} unit
     */
    const highestIn = (lo, hi, length, unit)=>{
        for (let end = hi; end - length >= lo;)
        {
            const from = Math.max(lo, pastRun(end, 0));
            const lies = Math.floor((first + end - length) / unit) * unit - first;
            if (end > from && lies >= from)
            {
                return lies;
            }
            end = pastRun(from, -1);
        }
        return -1;
    };
    /**
     * How many of the `length` pages from `start` were never given: new ones to the machine,
     * which has none of them back.
     *
     * @param {number} start @param {number} length
     */
    const untouched = (start, length)=>{
        let never = length;
        for (let index = start; index < start + length; index = (index | 31) + 1)
        {
            const bits = Math.min(32 - (index & 31), start + length - index);
            never -= bitsOf(Atomics.load(once, index >>> 5) >>> (index & 31)
                & (bits === 32 ? -1 : (1 << bits) - 1));
        }
        return never;
    };
    /** The pages of hint word `word` given before and free now, the run kept as taken. @param {number} word */
    const givenBits = word=>{
        const past = count - (word << 5);
        return Atomics.load(once, word) & ~(Atomics.load(used, word)
            | (keptTo > keptFrom ? keptBits(word) : 0)) & (past >= 32 ? -1 : (1 << past) - 1);
    };
    /**
     * How many pages given before are free now, `most` at most: those cost the machine nothing
     * more. None is known at once until one is given back.
     *
     * @param {number} most
     */
    const givenBack = most=>{
        if (Atomics.load(head, H_NONE_GIVEN) !== 0)
        {
            return 0;
        }
        // Set before the look: a page given back during it clears it again.
        Atomics.store(head, H_NONE_GIVEN, 1);
        let found = 0;
        for (let word = 0; word << 5 < count && found < most; word++)
        {
            found += bitsOf(givenBits(word));
        }
        if (found > 0 || keptTo > keptFrom)
        {
            Atomics.store(head, H_NONE_GIVEN, 0);
        }
        return Math.min(found, most);
    };
    /** The run of free pages given before `givenRun` found: its first index and its length. */
    const foundRun = { start: -1, length: 0 };
    /**
     * The shortest run of free pages given before that holds `length`, else the longest there is,
     * left in `foundRun`.
     *
     * @param {number} length
     */
    const givenRun = length=>{
        foundRun.start = -1;
        foundRun.length = 0;
        let since = 0;
        const ends = (/** @type {number} */ end)=>{
            const long = end - since;
            const best = foundRun.length;
            if (long > 0 && (long >= length ? best < length || long < best : long > best))
            {
                foundRun.start = since;
                foundRun.length = long;
            }
            since = end + 1;
        };
        for (let word = 0; word << 5 < count; word++)
        {
            const bits = givenBits(word);
            if (bits === -1)
            {
                continue;
            }
            const from = word << 5;
            if (bits === 0)
            {
                ends(from);
                since = from + 32;
                continue;
            }
            for (let taken = ~bits; taken !== 0; taken &= taken - 1)
            {
                ends(from + 31 - Math.clz32(taken & -taken));
            }
        }
        ends(count);
    };
    /**
     * How many pages from `start`, `length` at most, are free, `fresh` of them never given.
     *
     * @param {number} start @param {number} length @param {number} fresh
     */
    const freeFrom = (start, length, fresh)=>{
        let index = start;
        for (let left = fresh; index >= 0 && index < Math.min(count, start + length); index++)
        {
            const bit = 1 << (index & 31);
            if ((Atomics.load(used, index >>> 5) & bit) !== 0 || intoKept(index, 1)
                || ((Atomics.load(once, index >>> 5) & bit) === 0 && --left < 0))
            {
                break;
            }
        }
        return index - start;
    };
    /** The place's word (`PLACES`) that holds `word`, -1 for none. @param {number} word */
    const placeOfWord = word=>{
        for (let slot = H_PLACES; slot < H_PLACES + PLACES; slot++)
        {
            if (Atomics.load(head, slot) === word)
            {
                return slot;
            }
        }
        return -1;
    };
    /** `word` put in a place's word that is free: whether one was. @param {number} word */
    const takePlace = word=>{
        for (let slot = H_PLACES; slot < H_PLACES + PLACES; slot++)
        {
            if (Atomics.compareExchange(head, slot, 0, word) === 0)
            {
                return true;
            }
        }
        return false;
    };
    /** How many pages below the homes what can move leaves for what never moves. */
    const keptBelow = ()=>(
        // Before a program is there most of it: what never moves comes with one, in long ranges.
        Atomics.load(head, H_WINDOW) === 0 ? homesLo - (homesLo >>> 2)
            : Math.min(LOW_KEPT, homesLo >>> 1));
    /** The account's pages the memory's length holds now. */
    const reachedNow = ()=>Math.min(count, Math.max(0, lengthOf(memory) / PAGE_BYTES - first));
    /** A step past the memory's end, in pages (`STEP_LEAST`). */
    const stepNow = ()=>Math.max(STEP_LEAST, Math.min(STEP_MOST, reachedNow() >>> 4));
    /**
     * Where a range that grows to `length` pages is laid in an account without homes: inside the
     * memory's length, over the fewest pages never given; else just past those in use, a step left
     * below it, but with `inside`; -1 where there is no such room.
     *
     * @param {number} length @param {number} unit @param {boolean} [inside]
     */
    const roomFor = (length, unit, inside = false)=>{
        const held = reachedNow();
        let best = -1;
        let least = length + 1;
        longestSeen = 0;
        // Of each free run its places from the top down, and its lowest.
        for (let end = held; end > 0 && least > 0;)
        {
            const from = pastRun(end, 0);
            longestSeen = Math.max(longestSeen, end - from);
            const low = aligned(from, unit, first);
            const top = Math.floor((first + end - length) / unit) * unit - first;
            for (let lies = top; lies >= low && least > 0; lies = lies === low ? -1
                : Math.max(low, lies - Math.ceil(length / unit) * unit))
            {
                const never = untouched(lies, length);
                best = never < least ? lies : best;
                least = Math.min(least, never);
            }
            end = pastRun(from, -1);
        }
        if (best >= 0)
        {
            return best;
        }
        if (inside)
        {
            return -1;
        }
        const tail = pastRun(held, 0);
        longestSeen = Math.max(longestSeen, count - tail);
        const lies = aligned(Math.min(tail + Math.min(length, stepNow()), count - length), unit,
            first);
        return lies >= tail && lies + length <= count && freeAll(lies, length) ? lies : -1;
    };
    /**
     * Where `length` pages lie free for a range that grows and can move: below the homes while
     * enough is left there for what never moves, else at the far end, else below all the
     * same. -1 where there are none.
     *
     * @param {number} length @param {number} unit
     */
    const besideRun = (length, unit)=>{
        const low = highestIn(0, homesLo, length, unit);
        if (low >= 0 && freeBelow() - length >= keptBelow())
        {
            return low;
        }
        // By places of that length, each to grow in its own: the one with the fewest pages never
        // given, the highest of those (`besideHomes`).
        let best = -1;
        let least = length + 1;
        for (let start = Math.floor(count / length - 1) * length; start >= edgeNow()
            && least > 0; start -= length)
        {
            const lies = aligned(start, unit, first);
            if (lies + length <= count && freeAll(lies, length))
            {
                const never = untouched(lies, length);
                best = never < least ? lies : best;
                least = Math.min(least, never);
            }
        }
        if (best >= 0)
        {
            return best;
        }
        const past = highestIn(edgeNow(), count, length, unit);
        return past >= 0 ? past : low;
    };
    /**
     * Whether the `length` pages from `start` are free now.
     *
     * @param {number} start @param {number} length
     */
    const freeAll = (start, length)=>{
        for (let index = start; index < start + length; index++)
        {
            if ((Atomics.load(used, index >>> 5) & (1 << (index & 31))) !== 0)
            {
                return false;
            }
        }
        return true;
    };
    /** The page past the first homes, which others take last of all. */
    const leastEnd = homesLo + Math.min(HOMES_LEAST, homes.count >>> 3);
    /** The first page past the homes that are the program's. */
    const edgeNow = ()=>Math.max(leastEnd, Atomics.load(head, H_EDGE));
    /**
     * The run of `length` pages below the homes that the keeper can empty, of the fewest pages it
     * holds, and has emptied now: for what never moves. Null where there is none, or not in time.
     *
     * @param {number} length @param {number} unit
     */
    const clearedBelow = (length, unit)=>{
        const began = performance.now();
        for (let tries = 0; tries < CLEAR_TRIES && (tries === 0
            || performance.now() - began < CLEAR_MS); tries++)
        {
            const best = clearableBelow(length, unit);
            if (best < 0)
            {
                return null;
            }
            self.clearHomes(first + best, length, CLEAR_MS);
            const got = claimRun(best, length);
            if (got)
            {
                return got;
            }
            // What the keeper could not move - its index, a body being read - is passed over a
            // while: the run chosen would be the same each time, and none ever had.
            const until = performance.now() + STAYS_MS;
            for (let index = best; index < best + length; index++)
            {
                self.movable(first + index) && stayed.set(index, until);
            }
        }
        return null;
    };
    /**
     * The pages below the homes the keeper did not move out of, by index, each till when.
     *
     * @type {Map<number, number>}
     */
    const stayed = new Map();
    /**
     * Where the `length` pages below the homes lie whose every page is free or the keeper's, the
     * fewest of them its: -1 where there are none.
     *
     * @param {number} length @param {number} unit
     */
    const clearableBelow = (length, unit)=>{
        let best = -1;
        let least = length + 1;
        const now = stayed.size > 0 ? performance.now() : 0;
        for (let start = aligned(0, unit, first); start + length <= homesLo; start += unit)
        {
            let held = 0;
            for (let index = start; index < start + length && held < least; index++)
            {
                held += (Atomics.load(used, index >>> 5) & 1 << (index & 31)) === 0 ? 0
                    : self.movable(first + index) && !((stayed.get(index) ?? 0) > now) ? 1 : least;
            }
            best = held < least ? start : best;
            least = Math.min(least, held);
        }
        return best;
    };
    /**
     * The highest run within `[lo, top)`, claimed; null where there is none, or the memory would
     * not grow to it.
     *
     * @param {number} lo @param {number} top @param {number} length @param {number} unit
     */
    const highestTaken = (lo, top, length, unit)=>{
        for (let end = top; end - length >= lo;)
        {
            const start = Math.max(lo, pastRun(end, 0));
            const lies = Math.floor((first + end - length) / unit) * unit - first;
            const fits = lies >= start && end > start;
            const got = fits && !intoKept(lies, length) ? claimRun(lies, length) : null;
            if (got !== null)
            {
                return got || null;
            }
            end = fits ? end - 1 : pastRun(start, -1);
        }
        return null;
    };
    /**
     * A run for a take that says no place, in an account with homes. What never moves goes below
     * them, the keeper's bodies leaving for it; what can move only while enough is left there.
     * Else at the far end of the RAM: a program grows up from its lowest homes, and even a body
     * that could move may be lent as its home is wanted. Laid nearer, to keep the memory short,
     * up to 1,000 frames of a program of 600 MiB lay away and maps waited 15 to 40 ms.
     *
     * @param {number} length @param {number} unit @param {TakeKind} kind
     */
    const besideHomes = (length, unit, kind)=>{
        if (chargesNeed(length))
        {
            // The run kept is not among those pages: made for who asked it, it is had all the same.
            return keptTo - keptFrom === length ? lowestRun(keptFrom, keptTo, length, unit) : null;
        }
        const edge = edgeNow();
        const moves = kind === 'moves';
        const below = !moves || freeBelow() - length >= keptBelow()
            ? lowestRun(0, homesLo, length, unit) : null;
        if (below !== null)
        {
            return below;
        }
        // The run made for who asked one of this length, wherever it lies.
        const made = keptTo - keptFrom === length ? lowestRun(keptFrom, keptTo, length, unit)
            : null;
        if (made !== null)
        {
            return made;
        }
        return (kind === 'stays' ? clearedBelow(length, unit) : null)
            ?? highestTaken(edge, count, length, unit) ?? lowestRun(edge, count, length, unit)
            ?? (moves ? lowestRun(0, homesLo, length, unit) : null)
            ?? highestTaken(0, edge, length, unit);
    };
    /** @param {number} length @param {number} unit @param {TakeKind} [kind] */
    const anyRun = (length, unit, kind = 'stays')=>(homes.count > 0
        ? besideHomes(length, unit, kind) : lowestRun(0, count, length, unit));
    /**
     * What the keeper found for the run of `generation`, in words; '' where it said nothing.
     *
     * @param {number} generation
     */
    const foundSaid = generation=>{
        if (generation === 0 || Atomics.load(head, H_FOUND) !== generation)
        {
            return '';
        }
        return `; the cache has ${Atomics.load(head, H_FOUND_FREE)} pages free in a row, and could`
            + ` make ${Atomics.load(head, H_FOUND_MOST)}`;
    };
    /**
     * How things stand for those that wait for pages, in words, read by any thread and changing
     * nothing: who waits, the oldest first, for how many, inside the sections of which spaces;
     * whose the pages are; and of each space its frames, its pins and what is on its way back.
     */
    const standSaid = ()=>{
        /** @type {{ ticket: number, words: string }[]} */
        const waiting = [];
        for (let place = 0; place < HERE; place++)
        {
            const entry = hereAt(place);
            const who = Atomics.load(head, entry);
            const ticket = Atomics.load(head, entry + 1);
            if (who === 0 || ticket === 0)
            {
                continue;
            }
            const wants = Atomics.load(head, entry + 2);
            const inside = [];
            for (let k = 0; k < INSIDE_MOST; k++)
            {
                const space = Atomics.load(head, entry + H_INSIDE + k);
                space !== 0 && inside.push(space < 0 ? 'many' : `space ${space - 1}`);
            }
            const gone = identity.identities.live(who) ? '' : ' gone';
            const within = inside.length > 0 ? ` inside ${inside.join(', ')}` : '';
            const heldUp = Atomics.load(head, entry + H_HELD) !== 0 ? ' held up' : '';
            waiting.push({ ticket,
                words: `thread ${who}${gone} for ${wants || 'some'}${within}${heldUp}` });
        }
        waiting.sort((one, other)=>one.ticket - other.ticket | 0);
        const moves = Atomics.load(head, H_MOVES);
        const of = { free: 0, back: 0, frames: 0, cache: 0, taken: 0, placed: 0 };
        for (let index = 0; index < count; index++)
        {
            const word = Atomics.load(takers, index);
            of[word === 0 ? 'free' : word === RETURNING ? 'back' : isFramed(word) ? 'frames'
                : moves !== 0 && word === moves ? 'cache' : word > 0 ? 'taken' : 'placed']++;
        }
        const held = [];
        for (let place = 0; place < spaces; place++)
        {
            const there = self.spaceAt(place);
            if (there === null)
            {
                continue;
            }
            const end = there.at + (SPACE_KINDS + KIND_WRITING + 1) * 4;
            const its = new Int32Array(bufferReaching(memory, end), there.at,
                SPACE_KINDS + KIND_WRITING + 1);
            held.push(`space ${place}: ${self.heldBy(there.space)} frames,`
                + ` ${Atomics.load(its, SPACE_PINS)} pins,`
                + ` ${Atomics.load(its, SPACE_KINDS + KIND_EVICTING)} going out,`
                + ` ${Atomics.load(its, SPACE_KINDS + KIND_WRITING)} being written,`
                + ` ${Atomics.load(its, SPACE_GIVING)} waiting for quiet`);
        }
        const run = self.run();
        return `${waiting.length} wait${waiting.length === 0 ? '' : `: ${
            waiting.map(one=>one.words).join(', ')}`}; of ${count} pages ${of.free} free, ${
            of.back} on their way back, ${of.frames} the frames', ${of.cache} the cache's (${
            self.spare()} it may give), ${of.placed} placed, ${of.taken} taken and not placed${
            run === null ? '' : `; a run of ${run.length} asked${
                run.page < 0 ? '' : ` at page ${run.page}`}`}${
            held.length === 0 ? '' : `; ${held.join('; ')}`}`;
    };
    /** Whether the giver was asked anew since a refusal was last noted (`WORDS_SAID`). */
    let askedAnew = 0;
    /**
     * A refusal noted as things stand, over the one before it.
     *
     * @param {number} by @param {number} wanted
     */
    const noteRefused = (by, wanted)=>{
        const stood = [by, wanted, committed(), Atomics.load(head, H_COMMIT_LIMIT), takenNow(),
            self.heldByOthers(-1), takenByOthers(), self.spare(), freeNow(),
            Atomics.load(head, H_DEMAND), askedAnew, 0, 0, 0, 0, 0];
        askedAnew = 0;
        const mark = Atomics.load(head, H_MOVES);
        for (let index = 0; index < count; index++)
        {
            const word = Atomics.load(takers, index);
            stood[11] += mark !== 0 && word === mark ? 1 : 0;
            stood[15] += word === PLACED && mark !== PLACED ? 1 : 0;
        }
        stood[12] = Atomics.load(head, H_REFUSED + 13);
        stood[13] = Atomics.load(head, H_REFUSED + 14);
        stood[14] = Atomics.load(head, H_REFUSED + 15);
        for (let i = 0; i < stood.length; i++)
        {
            Atomics.store(head, H_REFUSED + 1 + i, stood[i]);
        }
        Atomics.add(head, H_REFUSED, 1);
    };
    /** The thread whose section holds back what waits for quiet in a space open here, 0 for none. */
    const holdsBack = ()=>{
        for (const one of sections.values())
        {
            const [who = 0] = one.heldBy();
            if (who !== 0)
            {
                return who;
            }
        }
        return 0;
    };
    /**
     * A wait that took `ms` counted (`LONG_WORDS`).
     *
     * @param {number} ms @param {number} wanted @param {number} holder
     */
    const noteLong = (ms, wanted, holder)=>{
        const took = Math.round(ms);
        Atomics.add(head, H_LONG, 1);
        Atomics.add(head, H_LONG + 1, took);
        for (let most = Atomics.load(head, H_LONG + 2); took > most;)
        {
            const was = Atomics.compareExchange(head, H_LONG + 2, most, took);
            if (was === most)
            {
                // Another as long at once may mix its words with these: a report's.
                Atomics.store(head, H_LONG + 3, wanted);
                Atomics.store(head, H_LONG + 4, identity.place);
                Atomics.store(head, H_LONG + 5, holder);
                return;
            }
            most = was;
        }
    };
    const longNow = ()=>{
        const [times, ms, longest, wanted, thread, by] = Array.from({ length: LONG_WORDS },
            (_, i)=>Atomics.load(head, H_LONG + i));
        return { times, ms, longest: times === 0 ? null
            : { ms: longest, wanted, thread, heldBy: by } };
    };
    const refusedNow = ()=>{
        const times = Atomics.load(head, H_REFUSED);
        if (times === 0)
        {
            return null;
        }
        const last = /** @type {Record<typeof REFUSED[number], number>} */ (Object.fromEntries(
            REFUSED.map((name, i)=>[name, Atomics.load(head, H_REFUSED + 1 + i)])));
        return { times, ...last, by: REFUSED_BY[last.by], word: WORDS_SAID[last.word] };
    };
    /**
     * The giver that is no space asked what it may give now, and its answer waited for: whether it
     * came. False where there is none, or this thread may not wait for one of another.
     */
    const giverAnew = ()=>{
        askedAnew = giverAnswers() ? 2 : 1;
        return askedAnew === 2;
    };
    const giverAnswers = ()=>{
        const who = Atomics.load(head, H_GIVER);
        if (who === 0 || !identity.identities.live(who) || (keeperHere === null && !mayBlock()))
        {
            return false;
        }
        const want = wanting();
        if (keeperHere !== null)
        {
            askKeeperHere();
            return true;
        }
        // An answer to a want before this one may have looked too early: waited past it.
        const deadline = deadlineOf(ROOM_MS);
        for (;;)
        {
            const answered = Atomics.load(head, H_ANSWERED);
            if ((answered - want | 0) >= 0)
            {
                return true;
            }
            if (waitFor(head, H_ANSWERED, answered, H_ANSWERED_SLEEPS, deadline) === 'timed-out')
            {
                return false;
            }
        }
    };
    /** The ticket of this thread's last wait refused, and when: it asks again with it. */
    let refusedTicket = 0;
    let refusedAt = -Infinity;
    /**
     * `withRoom` past a take that found nothing: a function of its own, so a take that finds
     * its page runs none of it.
     *
     * @template T
     * @param {number} wanted @param {(a: any, b: any) => (T | null)} take
     * @param {(a: any, b: any) => string} refused @param {any} a @param {any} b
     * @param {number} until @returns {T}
     */
    const waitRoomFor = (wanted, take, refused, a, b, until)=>{
        // Asked only where a space or the keeper could give and this thread waits for
        // it: a demand nobody takes would have the spaces evict for nothing. The keeper's
        // pages (`spare`) count as the frames do: its bodies leave for the want too.
        let frames = self.heldByOthers(-1);
        let spare = self.spare();
        // No refusal by an old word of the keeper's: once it had less than was wanted it says it
        // may give one page, or none, till it is asked, whatever was let go of since.
        if ((frames === 0 && spare === 0)
            || (wanted > 1 && freeNow() + frames + spare < wanted))
        {
            giverAnew();
            frames = self.heldByOthers(-1);
            spare = self.spare();
        }
        if (frames === 0 && spare === 0 && freeNow() < wanted)
        {
            throw noneHeld(refused(a, b));
        }
        if (!mayBlock())
        {
            throw new RoomRefused(`${refused(a, b)}; this thread may not wait for the`
                + ' spaces of frames to give pages', 'cannot-wait');
        }
        // More than a page: a run, which pages given apart do not make, so the run itself
        // is asked (`askRun`) - but where the take says it needs none (a space's map).
        const row = wanted > 1 && !takesApart;
        const free = wanted > 1 ? freeNow() : 0;
        if (wanted > 1 && free + frames + spare < wanted)
        {
            throw new RoomRefused(`${refused(a, b)}; ${free} pages free, ${frames} in`
                + ` the spaces' frames and ${spare} the keeper may give, fewer than the run`
                + ` of ${wanted}`, 'short');
        }
        let generation = 0;
        /** The last run asked, whose answer a refusal says. */
        let asks = 0;
        let place = -1;
        /**
         * Whether this taker is refused, as its look at `refusals` found nothing that could give.
         * It waits no more first; another refused since that look waited then, and its frames may
         * be what this one needs: it looks again. Of two short of each other's one goes on so.
         *
         * @param {number} refusals
         */
        const refusedAlone = refusals=>{
            if (place >= 0)
            {
                leaveHere(place, id);
                place = -1;
            }
            // But not for ever: others' refusals may come at each of its looks.
            if (Atomics.compareExchange(head, H_REFUSALS, refusals, (refusals + 1) | 0)
                === refusals || performance.now() - asked >= RUN_MS)
            {
                return true;
            }
            // The spaces said no to this ask: asked anew.
            if (generation !== 0 && self.runAsks(generation))
            {
                letGoRun(generation);
            }
            generation = 0;
            return false;
        };
        /** When the run was made the keeper's alone, 0 before. */
        let handed = 0;
        // The clock runs from the last step of a giver, never from the ask alone: a
        // giver is slow for as long as its disk is, and gives all the same.
        const asked = performance.now();
        let since = asked;
        let steps = row ? 0 : Atomics.load(head, H_STEPS);
        let stepped = false;
        let had = false;
        let ticketed = 0;
        let looks = 0;
        /** The thread whose section held this wait as it became a long one, 0 for none. */
        let holder = -1;
        let pause = 1;
        waits++;
        try
        {
            for (;;)
            {
                // The bell read before the take: a page given between is seen by it.
                let seen = Atomics.load(head, H_ROOM);
                const refusals = Atomics.load(head, H_REFUSALS);
                const rungWas = rungHere;
                // Every place taken: this taker waits too, in no order, and looks often.
                if (place < 0)
                {
                    // Refused a moment ago it goes before those that came after its ask then.
                    place = comeHere(wanted > 1 && !row ? 0 : wanted, performance.now()
                        - refusedAt < KEPT_MS ? refusedTicket : 0);
                    refusedAt = -Infinity;
                    wantStill();
                }
                const ticket = place < 0 ? 0 : Atomics.load(head, hereAt(place) + 1);
                ticketed ||= ticket;
                const out = outStill();
                // It stands for cold frames no longer than a picture has. Once: what is let out
                // is there for its next look.
                looks > 0 && performance.now() - asked >= STOOD_MS && freeNow() < wanted
                    && self.more(wanted, 'stood');
                if (holder < 0 && performance.now() - asked >= LONG_MS)
                {
                    holder = holdsBack();
                }
                /** @type {string | number} */
                let coming = ROOM_ASKED;
                let again = null;
                const outer = turn;
                const outerPlace = herePlace;
                const outerHeld = heldNow;
                const outerRow = rowNow;
                rowNow = row;
                turn = ticket;
                herePlace = place;
                heldNow = false;
                let held = false;
                let lack = 0;
                let none = 0;
                try
                {
                    self.seeWaited();
                    // Asked again where another's ask was let go of, or this one taken
                    // by another of its length.
                    if (row && (generation === 0 || !self.runAsks(generation)))
                    {
                        generation = self.askRun(wanted);
                        asks = generation || asks;
                    }
                    // A thread with a page file puts out the frames itself, of whichever
                    // space holds them: none is waited for that may be asleep.
                    if (giver !== null)
                    {
                        coming = giver(wanted, row ? self.run() : null);
                    }
                    lack = row ? lacks(wanted, generation) : 0;
                    if (row && place >= 0
                        && Atomics.exchange(head, hereAt(place) + H_LACK, lack) !== lack)
                    {
                        lack > 0 ? wantStill() : wantNoMore();
                    }
                    if (lack > 0 && giver !== null)
                    {
                        coming = giver(lack, null);
                    }
                    none = row ? whyNoRun(wanted, generation) : 0;
                    // Another's run has the slot: nothing can come before it is let go of.
                    heldNow ||= row && generation === 0;
                    held = heldNow;
                    sayHeld(held ? 1 : 0);
                    looks++;
                    again = take(a, b);
                }
                finally
                {
                    turn = outer;
                    herePlace = outerPlace;
                    heldNow = outerHeld;
                    rowNow = outerRow;
                }
                if (again !== null)
                {
                    had = true;
                    return again;
                }
                // What it rang itself up to here - a range taken and given back as the next
                // was refused - the take has seen: heard as news, it would have the wait
                // never sleep, nor this thread's servers run.
                const heard = Atomics.load(head, H_ROOM);
                if ((heard - seen | 0) === (rungHere - rungWas | 0))
                {
                    seen = heard;
                }
                const stays = giver === null && !row ? whyNoPage() : 0;
                // Only pins in the way: held for a copy or a draw, they end by themselves, and
                // a taker refused asks no more. Waited for the time a silent giver is.
                const pinned = coming === ROOM_PINNED || ((none | stays) & RUN_PINNED) !== 0;
                if (pinned && performance.now() < Math.min(asked + (out ? RUN_MS : ROOM_MS), until))
                {
                    wantStill();
                    askKeeperHere();
                    pause = Math.min(2 * pause, LOOK_MS, Math.max(0, until - performance.now()));
                    waitForPin(generation, seen, pause);
                    generation = row ? 0 : generation;
                    continue;
                }
                if ((typeof coming === 'string' || none !== 0 || stays !== 0 || pinned)
                    && !refusedAlone(refusals))
                {
                    continue;
                }
                if (typeof coming === 'string')
                {
                    throw new RoomRefused(`${refused(a, b)}; ${coming}`, 'pinned');
                }
                if (none !== 0)
                {
                    throw new RoomRefused(`${refused(a, b)}; ${runSaid(wanted, none)}${lieSaid()}`
                        + foundSaid(asks),
                    (none & RUN_PINNED) !== 0 ? 'pinned' : 'apart');
                }
                if (stays !== 0 || pinned)
                {
                    throw new RoomRefused(`${refused(a, b)}; no frame of any space can go (${
                        pinned ? `pinned, none let go of in ${
                            Math.min(out ? RUN_MS : ROOM_MS,
                                Math.round(performance.now() - asked))} ms`
                            : 'every one written, with no page file in the run'}) and the keeper`
                        + ' has none to give', 'pinned');
                }
                const comingHere = self.coming(-1, true);
                // Held up by takers that wait: they are at it, or refused.
                const atIt = held || (row && lack === 0 ? runMoves(generation)
                    : coming === ROOM_COMING || self.spare() > 0 || comingHere > 0);
                // What could give when it was asked holds nothing any more.
                if (!atIt && self.heldByOthers(-1) === 0 && self.spare() === 0
                    && Atomics.load(head, H_ROOM) === seen)
                {
                    throw noneHeld(refused(a, b) + foundSaid(asks));
                }
                // Given to another meanwhile: wanted again, after the look, as a want
                // raised before a take that finds its page has a giver give twice.
                wantStill();
                const now = performance.now();
                // The caller's own time, whoever is at it.
                if (now >= until)
                {
                    throw new RoomRefused(`${refused(a, b)}; ${wanted} page${wanted > 1 ? 's' : ''}`
                        + ` asked of the spaces of frames, not had in its caller's time (waited ${
                            Math.round(now - asked)} ms); asked ${looks} times; ${standSaid()}`,
                    'timed-out');
                }
                // What was on its way failed, went elsewhere or did not come by a look's
                // time: the keeper, which left the want to it, is asked.
                const late = (!row || lack > 0) && now - asked >= LOOK_MS;
                if (late && place >= 0)
                {
                    Atomics.store(head, hereAt(place) + 3, wanted);
                }
                if (self.spare() > 0 && (late || comingHere === 0))
                {
                    wanting();
                }
                const stepsNow = row && lack === 0 ? runSteps(generation)
                    : Atomics.load(head, H_STEPS);
                if (stepsNow !== steps)
                {
                    steps = stepsNow;
                    since = now;
                    stepped = now !== asked;
                }
                if (row && lack === 0)
                {
                    if (handed === 0 && now - since >= LOOK_MS && toKeeper(generation))
                    {
                        handed = now;
                    }
                    else if (handed > 0 && now - handed >= KEEPER_MS)
                    {
                        // Its thread does not answer: the spaces' again.
                        handed = Infinity;
                        leaveKeeper(generation);
                    }
                }
                const bound = !atIt ? ROOM_MS : wanted > 1 ? RUN_MS : STEP_MS;
                // The clock read as well as the bell: a take that rings it as it fails
                // (a range of it given back) would wake every wait, and none would end.
                // A run is made of a bounded work: its whole wait is bounded. So is a page's once a
                // giver took a step: what it gave went elsewhere, and its own put-outs are steps
                // too, so a taker whose pages go to others would wait for ever.
                const spent = (row || stepped) && now - asked >= RUN_MS;
                const over = now - since >= bound || spent;
                if (over)
                {
                    const bounded = spent ? RUN_MS : bound;
                    // The numbers of that moment, so a run in the field says what was short.
                    const numbers = ` (waited ${Math.round(now - asked)} ms, ${
                        stepped ? `a giver's last step ${Math.round(now - since)} ms ago`
                            : 'no step of a giver'}; ${self.demand()} wanted, ${
                        self.coming()} on the way, ${self.spare()} the keeper may give)`;
                    throw new RoomRefused(`${refused(a, b)}; ${row
                        ? `a run of ${wanted} pages ${generation === 0
                            ? 'waited all the while for another\'s run asked of the spaces'
                                + ' of frames'
                            : `asked of the spaces of frames, not made in ${bounded} ms`}`
                        : `${wanted} page${wanted > 1 ? 's' : ''} asked of the spaces of frames,`
                            + ` none given in ${bounded} ms`}${numbers}; asked ${looks} times;`
                        + ` ${standSaid()}`, 'timed-out');
                }
                askKeeperHere();
                // Its own put-outs are settled by no other thread, and a giver gone or
                // stopped rings nothing: looked at again in a while whatever rings.
                waitFor(head, H_ROOM, seen, H_ROOM_SLEEPS, Math.min(since + bound, until,
                    now + (coming === ROOM_ASKED && place >= 0 ? LOOK_MS : SETTLE_MS)));
            }
        }
        finally
        {
            waits--;
            holder >= 0 && noteLong(performance.now() - asked, wanted, holder);
            if (!had)
            {
                refusedTicket = ticketed;
                refusedAt = performance.now();
            }
            // It waits no more, said first: who has the slot next finds its frames may leave.
            if (place >= 0)
            {
                leaveHere(place, id);
            }
            if (generation !== 0 && self.runAsks(generation))
            {
                letGoRun(generation);
            }
            // A page or a run it left is the next one's.
            if (anyWaits())
            {
                self.ringRoom();
            }
        }
    };
    /**
     * Sleeps `pause` ms at most where only pins keep a page or a run from coming. A run was
     * refused for good: its ask is let go of and made anew after, so another's has the slot
     * meanwhile, and the bell, which that rings, ends no sleep of a run's.
     *
     * @param {number} generation  the run's, 0 for a page
     * @param {number} seen @param {number} pause
     */
    const waitForPin = (generation, seen, pause)=>{
        const until = performance.now() + pause;
        if (generation === 0)
        {
            waitFor(head, H_ROOM, seen, H_ROOM_SLEEPS, until);
            return;
        }
        if (self.runAsks(generation))
        {
            letGoRun(generation);
        }
        while (performance.now() < until)
        {
            waitFor(head, H_ROOM, Atomics.load(head, H_ROOM), H_ROOM_SLEEPS, until);
        }
    };
    /**
     * Why nobody can give a page, for a thread that puts out no frames itself, 0 while somebody
     * may: the keeper has none, and the spaces' words show no frame that may go, now or once it
     * is read back or written - `RUN_PINNED` where one could but for its pins, else
     * `RUN_APART`. So a space whose thread sleeps on such frames is not waited for. The look
     * ends at the first page that may come.
     */
    const whyNoPage = ()=>{
        if (self.spare() > 0 || self.heldByOthers(-1) === 0)
        {
            return 0;
        }
        for (let place = 0; place < spaces; place++)
        {
            // One that said no place for its words answers for itself.
            if (Atomics.load(head, H_SPACE_AT + place) > 1 && self.spaceAt(place) === null)
            {
                return 0;
            }
        }
        let why = RUN_APART;
        const began = self.lookIn();
        try
        {
            const kindOf = runKinds(self, 0);
            for (let page = first; page < first + count; page++)
            {
                const kind = kindOf(page);
                if (kind !== RUN_APART && kind !== RUN_PINNED)
                {
                    return 0;
                }
                why = kind === RUN_PINNED ? RUN_PINNED : why;
            }
            return why;
        }
        finally
        {
            began && self.lookOut();
        }
    };
    /**
     * Why nobody can make the run of `generation`, 0 while somebody may: no page of it chosen,
     * the keeper said it can make none or has nothing, and the spaces refused it, hold no
     * frame, or as their words say have none to make it of. So a space whose thread sleeps on
     * its pins is not waited for. Held up by takers that wait, only a circle is refused.
     *
     * @param {number} wanted @param {number} generation
     */
    const whyNoRun = (wanted, generation)=>{
        const run = generation === 0 || !self.runAsks(generation) ? null : self.run();
        if (run === null || run.page >= 0 || (self.spare() > 0
            && (Atomics.load(head, H_RUN_WHY) & RUN_NOT_KEPT) === 0))
        {
            return 0;
        }
        const refusal = runRefusal(generation);
        // Nothing of the spaces' and the keeper's any more: said as such by the wait.
        if (refusal !== 0 || self.heldByOthers(-1) === 0)
        {
            return refusal || (self.spare() > 0 ? RUN_APART : 0);
        }
        // One that said no place for its words answers for itself.
        for (let place = 0; place < spaces; place++)
        {
            if (Atomics.load(head, H_SPACE_AT + place) > 1 && self.spaceAt(place) === null)
            {
                return 0;
            }
        }
        const began = self.lookIn();
        try
        {
            const why = Math.max(0, -runFor(self, wanted, run.floor, runKinds(self)));
            return why === RUN_WAITED && !self.heldUp() ? 0 : why;
        }
        finally
        {
            began && self.lookOut();
        }
    };
    /**
     * The run asked at `generation`, chosen of frames that make no step - they wait for a section,
     * or for a thread that waits itself - made the keeper's, to make of its bodies alone: whether
     * it was. Not where it said none already, nor while a frame is being written.
     *
     * @param {number} generation
     */
    const toKeeper = generation=>{
        const run = self.run();
        if (run === null || run.page < 0 || !self.runAsks(generation) || self.spare() === 0
            || (Atomics.load(head, H_RUN_WHY) & RUN_NOT_KEPT) !== 0 || beingWritten())
        {
            return false;
        }
        // Said before the choice is taken back, so no space chooses it again first.
        sayRun(H_RUN_WHY, WHY_BITS, generation, either, RUN_TO_KEEPER);
        self.unchooseRun(generation, run.page, first);
        wanting();
        return true;
    };
    /** The run asked at `generation` any space's to choose again. @param {number} generation */
    const leaveKeeper = generation=>{
        if ((Atomics.load(head, H_RUN_WHY) & (RUN_TO_KEEPER | RUN_KEEPING)) === RUN_TO_KEEPER)
        {
            sayRun(H_RUN_WHY, WHY_BITS, generation, without, RUN_TO_KEEPER);
            self.ringRoom();
        }
    };
    /** Whether a frame of any space is being written now, which a slow disk may take long over. */
    const beingWritten = ()=>{
        for (let place = 0; place < spaces; place++)
        {
            const there = self.spaceAt(place);
            if (there !== null && Atomics.load(new Int32Array(bufferTo(memory, there.at
                + (SPACE_KINDS + KIND_WRITING + 1) * 4), there.at,
            SPACE_KINDS + KIND_WRITING + 1), SPACE_KINDS + KIND_WRITING) > 0)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * Whether somebody is making the run of `generation`: its pages chosen and some of them
     * on their way to this thread, or the keeper emptying its own for it. With none asked (0),
     * whether another's run, which this one waits for, is asked still.
     *
     * @param {number} generation
     */
    const runMoves = generation=>{
        const run = self.run();
        return run !== null && (generation === 0
            || (run.page >= 0 ? self.coming(-1, true) > 0
                : (Atomics.load(head, H_RUN_WHY) & RUN_KEEPING) !== 0 && self.spare() > 0));
    };
    /**
     * How many pages a run chosen lacks beside those on their way in it: its pages may all be
     * free and as many be needed by charges, so others are wanted for them, as single ones.
     *
     * @param {number} wanted @param {number} generation
     */
    const lacks = (wanted, generation)=>{
        const run = Atomics.load(head, H_CHARGED) !== 0 && generation !== 0
            ? self.run() : null;
        if (run === null || run.page < 0 || !self.runAsks(generation))
        {
            return 0;
        }
        let taken = 0;
        for (let page = run.page; page < run.page + run.length; page++)
        {
            taken += self.taken(page) ? 1 : 0;
        }
        // `freeNow` leaves the run's own free pages out.
        return Math.max(0, wanted - (freeNow() + run.length - taken) - taken);
    };
    /**
     * A number that changes with each step towards the run of `generation` and with no other:
     * the pages chosen and how many of them are taken still, or, while the keeper empties its
     * own for it, its writes.
     *
     * @param {number} generation
     */
    const runSteps = generation=>{
        const run = self.run();
        if (run === null || generation === 0)
        {
            return run === null ? 0 : run.generation;
        }
        if (run.page < 0)
        {
            return (Atomics.load(head, H_RUN_WHY) & RUN_KEEPING) !== 0
                ? Atomics.load(head, H_STEPS) : 0;
        }
        let taken = 0;
        for (let index = run.page - first; index < run.page - first + run.length; index++)
        {
            taken += Atomics.load(takers, index) === 0 ? 0 : 1;
        }
        return -((run.page - first) * (count + 1) + taken + 1);
    };
    /** @type {Pages} */
    const self = {
        id,
        identity,
        memory,
        at,
        first,
        count,
        spaces,
        homesAt: first + homesLo,
        homes: homes.count,
        holdHomes: space=>homes.count > 0 && holdPlaces(space),
        holdHome: space=>homes.count === 0 && holdPlaces(space),
        windowPlace: ()=>(homes.count === 0 || Atomics.load(head, H_WINDOW) === 0 ? -1
            : ((Atomics.load(head, H_WINDOW) >>> 0) - 1) % spaces),
        homesHeld: space=>homes.count > 0 && Atomics.load(head, H_WINDOW) === space + 1,
        homesFor(frames){
            // By steps of 4 MiB: the keeper is told of a few homes at a time, not of each.
            const edge = Math.min(homesHi, homesLo + Math.ceil(frames / EDGE_STEP) * EDGE_STEP);
            for (let was = Atomics.load(head, H_EDGE); was < edge;)
            {
                const now = Atomics.compareExchange(head, H_EDGE, was, edge);
                if (now === was)
                {
                    wanting();
                    return;
                }
                was = now;
            }
        },
        homesAhead(){
            const edge = homes.count > 0 ? Atomics.load(head, H_EDGE) : 0;
            const cleared = Math.max(homesLo, Atomics.load(head, H_CLEARED));
            if (edge <= cleared)
            {
                return null;
            }
            // A part at a time, the rest wanted still: the keeper's thread has other work.
            const length = Math.min(edge - cleared, EDGE_STEP);
            Atomics.store(head, H_CLEARED, cleared + length);
            cleared + length < edge && wanting();
            return { page: first + cleared, length };
        },
        placeWanted(){
            for (let slot = H_PLACES; slot < H_PLACES + PLACES; slot++)
            {
                const word = Atomics.load(head, slot);
                if (word !== 0)
                {
                    return { page: first + (word & PLACE_PAGE) - 1,
                        length: word >>> PLACE_SHIFT & PLACE_MOST, gently: word < 0 };
                }
            }
            return null;
        },
        homesEnd: ()=>(homes.count > 0 ? first + edgeNow() : 0),
        homeStays: page=>Atomics.load(head, H_STAYS) === page + 1,
        placeCleared({ page, length, gently }, stays = false){
            stays && Atomics.store(head, H_STAYS, page + 1);
            const slot = placeOfWord(placeAsked(page - first, length, gently));
            if (slot >= 0 && Atomics.exchange(head, slot, 0) !== 0)
            {
                self.ringRoom();
            }
        },
        clearHomes(page, length, ms, gently = false){
            const word = placeAsked(page - first, Math.min(length, PLACE_MOST), gently);
            const until = performance.now() + ms;
            let asked = false;
            for (;;)
            {
                const seen = Atomics.load(head, H_ROOM);
                if (asked && placeOfWord(word) < 0)
                {
                    return;
                }
                if (!asked && (placeOfWord(word) >= 0 || takePlace(word)))
                {
                    asked = true;
                    wanting();
                    // Answered here at once where the keeper is this thread's.
                    askKeeperHere();
                    continue;
                }
                const now = performance.now();
                if (now >= until || !mayBlock())
                {
                    // Not waited for: the keeper sees to it when it can.
                    const slot = asked && ms > 0 ? placeOfWord(word) : -1;
                    slot >= 0 && Atomics.compareExchange(head, slot, word, 0);
                    return;
                }
                askKeeperHere();
                waitFor(head, H_ROOM, seen, H_ROOM_SLEEPS, Math.min(until, now + 2));
            }
        },
        reach: end=>holding(end - first),
        movesAside(){
            const run = self.run();
            let lack = run === null ? Infinity : run.length - (count - takenNow());
            // Those given back that wait for the readers inside are as good as free.
            for (let place = 0; lack > 0 && lack <= count && place < spaces; place++)
            {
                const there = self.waitedIn(place) ? null : self.spaceAt(place);
                lack -= there === null ? 0 : Math.max(0, Atomics.load(
                    new Int32Array(bufferTo(memory, there.at + SPACE_GIVING * 4 + 4),
                        there.at, SPACE_GIVING + 1), SPACE_GIVING));
            }
            return lack <= 0;
        },
        takeAside(){
            check();
            readKept();
            // Whoever waits for a page loses none: the one it leaves is given for it.
            const one = homes.count > 0 ? besideHomes(1, 1, 'moves') : lowestRun(0, count, 1, 1);
            return one === null ? -1 : one.page;
        },
        takeHome(page, length = 1){
            check();
            const start = whole('pages', 'a home', page, first + homesLo, first + homesHi - 1)
                - first;
            whole('pages', 'homes', length, 1, homesHi - start);
            const waited = anyWaits();
            readKept();
            if (intoKept(start, length) || (waited && !spared(length)) || chargesNeed(length))
            {
                return null;
            }
            const run = claimRun(start, length) || null;
            return waited ? pastWaiters(run, length) : run;
        },
        take(){
            check();
            const waited = anyWaits();
            if (waited && !spared(1))
            {
                return null;
            }
            readKept();
            if (owing && chargesNeed(1))
            {
                return null;
            }
            if (homes.count > 0)
            {
                const run = besideHomes(1, 1, 'moves');
                const one = run === null ? null
                    : { page: run.page, given: run.given.length > 0 };
                return waited ? pastWaiters(one, 1) : one;
            }
            // The words past which nothing is kept: read bare, as with no run kept.
            const keptLo = keptTo > keptFrom ? keptFrom >>> 5 : words;
            const keptHi = keptTo > keptFrom ? (keptTo + 31) >>> 5 : 0;
            for (let word = 0; word < words; word++)
            {
                const kept = word >= keptLo && word < keptHi ? keptBits(word) : 0;
                for (let value = Atomics.load(used, word) | kept; value !== -1;
                    value = Atomics.load(used, word) | kept)
                {
                    // The word's lowest clear bit: ~w & (w + 1) keeps it alone.
                    const free = word * 32 + 31 - Math.clz32(~value & (value + 1));
                    if (free >= count)
                    {
                        return null;
                    }
                    if (claim(free))
                    {
                        // Given back however the grow ends, a throw included.
                        let held = false;
                        let counted = false;
                        try
                        {
                            counted = holding(free + 1);
                            held = counted && (!owing || mayKeep(1));
                        }
                        finally
                        {
                            if (!held)
                            {
                                unclaim(free, counted);
                            }
                        }
                        const got = held ? { page: first + free,
                            given: givenOnce(free) && !tookZeroed(free) } : null;
                        return waited ? pastWaiters(got, 1) : got;
                    }
                }
            }
            return null;
        },
        zeroAhead(most){
            check();
            whole('pages', 'pages to zero', most);
            let done = 0;
            for (let word = 0; word << 5 < count && done < most; word++)
            {
                readKept();
                for (let bits = givenBits(word) & ~Atomics.load(zeroed, word);
                    bits !== 0 && done < most; bits &= bits - 1)
                {
                    if (anyWaits() || (done & 15) === 0 && freeNow() < ZEROED_BESIDE)
                    {
                        return done;
                    }
                    const index = word * 32 + 31 - Math.clz32(bits & -bits);
                    if (claim(index))
                    {
                        try
                        {
                            // Looked at as a take does where late writes are watched for.
                            givenOnce(index);
                            const byte = (first + index) * PAGE_BYTES;
                            memoryBytes = viewReaching(memoryBytes, memory, byte + PAGE_BYTES);
                            zero(memoryBytes, byte, PAGE_BYTES);
                            Atomics.or(zeroed, word, 1 << (index & 31));
                            done++;
                        }
                        finally
                        {
                            unclaim(index, false);
                        }
                        // One that looked for a page meanwhile may sleep for want of this one.
                        anyWaits() && self.ringRoom();
                    }
                }
            }
            return done;
        },
        takeAt(page, length){
            check();
            const start = whole('pages', 'a page', page) - first;
            whole('pages', 'a run of', length, 1);
            const waited = anyWaits();
            readKept();
            // The run kept is no adjacent take's: only a run of exactly it takes it.
            if (!(start >= 0 && start + length <= count) || intoKept(start, length)
                || (waited && !spared(length)) || chargesNeed(length))
            {
                return null;
            }
            const run = claimRun(start, length) || null;
            return waited ? pastWaiters(run, length) : run;
        },
        takeRun(length, unit = 1, kind = 'stays'){
            check();
            if (!(Number.isInteger(unit) && unit > 0))
            {
                throw new RangeError(`pages: runs aligned to ${unit} pages`);
            }
            if (!anyWaits())
            {
                return anyRun(length, unit, kind);
            }
            readKept();
            // The run kept is its asker's already: none of it is owed to another.
            if (keptTo - keptFrom === length)
            {
                return anyRun(length, unit, kind);
            }
            return spared(length) ? pastWaiters(anyRun(length, unit, kind), length) : null;
        },
        besideHomes: length=>homes.count === 0 || besideRun(length, 1) >= 0,
        offHomes: length=>homes.count === 0 || highestIn(0, homesLo, length, 1) >= 0
            || highestIn(homesLo + homes.count, count, length, 1) >= 0,
        rowRoom(length){
            readKept();
            const half = Math.ceil(length / 2);
            let start = roomFor(length, 1, true);
            start = start < 0 ? roomFor(half, 1, true) : start;
            start = start < 0 ? roomFor(length, 1) : start;
            return start < 0 ? null : first + start;
        },
        takeGiven(length, beside, row){
            readKept();
            const back = givenBack(length);
            if (back === 0)
            {
                return null;
            }
            /** @type {{ page: number, given: number[], length: number }[]} */
            const got = [];
            let fresh = length - back;
            let left = length;
            for (let next = beside; left > 0;)
            {
                let start = next - first;
                let long = freeFrom(start, left, fresh);
                if (long === 0)
                {
                    givenRun(Math.max(left, row));
                    start = foundRun.start;
                    long = Math.min(left, foundRun.length);
                }
                const run = long > 0 ? self.takeAt(first + start, long) : null;
                if (run === null)
                {
                    break;
                }
                got.push({ ...run, length: long });
                left -= long;
                fresh -= long - run.given.length - zeroedOfRun;
                next = first + start + long;
            }
            return got;
        },
        takeRow(length){
            readKept();
            // Whole of pages given before, where those free lie so: a touched one is the
            // machine's for good. Else the lowest row there is, never touched it may be.
            if (givenBack(length) === length)
            {
                givenRun(length);
                const run = foundRun.length >= length ? self.takeAt(first + foundRun.start, length)
                    : null;
                if (run !== null)
                {
                    return run;
                }
            }
            return self.takeRun(length, 1, 'moves');
        },
        roomToGrow(length, unit = 1, among = false){
            readKept();
            const start = homes.count === 0 ? roomFor(length, unit)
                : among ? highestIn(homesLo, edgeNow(), length, unit) : besideRun(length, unit);
            return start < 0 ? null : first + start;
        },
        highestRun(length, unit = 1, limit = count){
            check();
            whole('pages', 'a run of', length, 1);
            readKept();
            // Walked down from the top by whole runs, the free and the taken, a word a step.
            let end = Math.min(count, whole('pages', 'a search limit', limit));
            longestSeen = 0;
            while (end > 0)
            {
                const start = pastRun(end, 0);
                longestSeen = Math.max(longestSeen, end - start);
                const lies = Math.floor((first + end - length) / unit) * unit - first;
                if (lies >= start && end > start)
                {
                    return first + lies;
                }
                end = pastRun(start, -1);
            }
            return null;
        },
        longestSeen: ()=>longestSeen,
        takeInWord(offset, avoid, length){
            check();
            if (!(Number.isInteger(offset) && offset >= 0 && offset < 32))
            {
                throw new RangeError(`pages: offset ${offset} in a word`);
            }
            // One page chosen for where it lies: a taker that waits comes first.
            if (anyWaits() && !spared(1))
            {
                return null;
            }
            readKept();
            let spare = -1;
            const held = homes.count > 0;
            for (let k = 0, all = count >>> 5; k < all; k++)
            {
                // Beside a program's homes: below them, then from the far end.
                const below = held ? homesLo >>> 5 : all;
                const start = (k < below ? k : all - 1 - (k - below)) * 32;
                if (held && start + 32 > homesLo && start < edgeNow())
                {
                    continue;
                }
                if (Atomics.load(used, start >>> 5) === 0 && !intoKept(start, 32))
                {
                    if (first + start >= avoid + length || first + start + 32 <= avoid)
                    {
                        return claimRun(start + offset, 1) || null;
                    }
                    spare = start;
                }
            }
            return spare < 0 ? null : claimRun(spare + offset, 1) || null;
        },
        reserveRun(length){
            check();
            return lowestRun(count, total, length, 1)?.page ?? null;
        },
        charge(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            const mark = index >= count && index < total ? Atomics.load(takers, index) : 0;
            if (!(mark < 0))
            {
                throw new RangeError(`pages: 0x${page.toString(16)} is no page of a range`
                    + ' reserved in the room and placed');
            }
            const slot = index - count;
            if ((Atomics.load(charges, slot) & CHARGED) !== 0)
            {
                return false;
            }
            readKept();
            const none = (anyWaits() && !spared(1)) || (keptTo > keptFrom && freeNow() < 1);
            lockAccount();
            try
            {
                // Charged by another meanwhile, with the last page maybe: not refused.
                if ((Atomics.load(charges, slot) & CHARGED) !== 0)
                {
                    return false;
                }
                if (none)
                {
                    return null;
                }
                // The number first, as a take's claim: of a take and a charge at once one
                // sees the other. One that ends between leaves it high till its repair.
                const alone = Atomics.add(head, H_CHARGED, 1) === 0;
                if (!((!alone && lowerLeft(1) >= 0) || countLeft() >= 0))
                {
                    Atomics.sub(head, H_CHARGED, 1);
                    countLeft();
                    return null;
                }
                // Written from now on: zeroed by the next reservation of it.
                givenOnce(index);
                Atomics.store(charges, slot, CHARGED | TOUCHED);
                return true;
            }
            finally
            {
                unlockOwned(head, H_LOCK, identity);
            }
        },
        charged: page=>page >= first + count && page < first + total
            && (Atomics.load(charges, page - first - count) & CHARGED) !== 0,
        uncharge(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            const mark = index >= count && index < total ? Atomics.load(takers, index) : 0;
            const slot = index - count;
            if (!(mark < 0) || (Atomics.load(charges, slot) & CHARGED) === 0)
            {
                return 0;
            }
            lockAccount();
            const was = Atomics.and(charges, slot, ~CHARGED) & CHARGED;
            if (was !== 0)
            {
                Atomics.sub(head, H_CHARGED, 1);
                lowerLeft(-1);
            }
            unlockOwned(head, H_LOCK, identity);
            if (was !== 0 && turn === 0 && anyWaits())
            {
                self.ringRoom();
            }
            return was;
        },
        marked(mark){
            markWord(mark);
            /** @type {number[]} */
            const found = [];
            // A plain read of each word, the one walk: whoever gives one back takes it
            // again by its mark first (`retake`), which a stale read loses.
            for (let index = 0; index < count; index++)
            {
                if (takers[index] === mark)
                {
                    found.push(first + index);
                }
            }
            return found;
        },
        holders(){
            /** @type {Map<number, number>} */
            const marks = new Map();
            /** @type {Map<number, number>} */
            const taken = new Map();
            let placed = 0;
            let free = 0;
            // Plain reads, one walk: a figure of now, as `marked` is.
            for (let index = 0; index < count; index++)
            {
                const word = takers[index];
                if (word === 0)
                {
                    free++;
                }
                else if (word === PLACED || word === RETURNING || isFramed(word))
                {
                    placed++;
                }
                else if (word < PLACED)
                {
                    marks.set(word, (marks.get(word) ?? 0) + 1);
                }
                else
                {
                    taken.set(word, (taken.get(word) ?? 0) + 1);
                }
            }
            return { free, frames: self.heldByOthers(-1), placed, marks, taken };
        },
        nameOn(page){
            const index = whole('pages', 'a page', page) - first;
            const word = index >= 0 && index < total ? Atomics.load(takers, index) : 0;
            return word >= 0 || isFramed(word) || self.movable(page) ? ''
                : nameIn(word) || nameIn(nameOf(word));
        },
        holderOf(page){
            const index = whole('pages', 'a page', page) - first;
            const word = index >= 0 && index < total ? Atomics.load(takers, index) : 0;
            if (word === 0)
            {
                return { by: 'free', id: 0 };
            }
            if (word > 0)
            {
                return { by: 'taken', id: word };
            }
            if (isFramed(word))
            {
                return { by: 'frames', id: self.framer(page) };
            }
            if (self.movable(page))
            {
                return { by: 'cache', id: -word };
            }
            const name = nameIn(word) || nameIn(nameOf(word));
            return name === '' ? { by: 'placed', id: word < PLACED ? -word : 0 }
                : { by: 'placed', id: word > -NAMED ? -word : 0, name };
        },
        named: namedMark,
        nameBy: names=>{
            nameOf = names;
        },
        movedBy(mark){
            Atomics.store(head, H_MOVES, mark);
        },
        movable: page=>{
            const mark = Atomics.load(head, H_MOVES);
            return mark !== 0 && self.placedAs(page) === mark;
        },
        placedAs: page=>{
            const word = page >= first && page < first + total
                ? Atomics.load(takers, page - first) : 0;
            return word < 0 && !isFramed(word) ? word : 0;
        },
        markOf: page=>{
            const word = page >= first && page < first + total
                ? Atomics.load(takers, page - first) : 0;
            return word < PLACED && !isFramed(word) ? word : 0;
        },
        get room(){
            return room;
        },
        give(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            owing && noteLeft();
            if (watch !== null && index >= 0 && index < count
                && Atomics.load(takers, index) !== 0)
            {
                Atomics.add(watch, 0, 1);
                signPage(wordsOf(index), id, Atomics.load(takers, index), Date.now());
            }
            const was = index >= 0 && index < total ? Atomics.exchange(takers, index, 0) : 0;
            if (was === 0)
            {
                // A repair may have given it back while this thread was fenced.
                check();
                throw new Error(`pages: 0x${page.toString(16)} is not taken`);
            }
            clearBit(index);
            owing && index < count && leftNoted && raiseLeft();
            // Nobody else says a page came back to a taker that waits. One it gives
            // back itself in its look is no news to it: it would wake itself for ever.
            if (turn === 0 && anyWaits())
            {
                self.ringRoom();
            }
        },
        placed(page, length = 1, mark = PLACED){
            check();
            whole('pages', 'a page', page);
            whole('pages', 'a run of', length, 1);
            // A frame's page names a space of this account's (`framedBy`).
            if (mark !== PLACED && !(Number.isInteger(mark) && mark >= FRAMED
                && mark - FRAMED < spaces))
            {
                markWord(mark);
            }
            for (let index = page - first; index < page - first + length; index++)
            {
                if (!(index >= 0 && index < total)
                    || Atomics.compareExchange(takers, index, id, mark) !== id)
                {
                    check();
                    throw new Error(`pages: 0x${(first + index).toString(16)} was not taken`
                        + ` by opening ${id}, or was placed`);
                }
            }
        },
        retake(page, mark){
            check();
            // No mark given: a page placed with none (an owner's own record says whose);
            // -1 named as a mark is no mark's size, refused.
            const was = mark === undefined ? PLACED
                : mark === RETURNING && Atomics.load(head, BINDING_LOCK) === id
                    ? RETURNING : markWord(mark);
            const index = whole('pages', 'a page', page) - first;
            if (!(index >= 0 && index < total)
                || Atomics.compareExchange(takers, index, was, id) !== was)
            {
                return false;
            }
            return true;
        },
        takerOf: page=>{
            const word = page >= first && page < first + total
                ? Atomics.load(takers, page - first) : 0;
            return word > 0 && word !== RETURNING ? word : 0;
        },
        gone(opening, recorded = ()=>false){
            check();
            if (opening === id || opening === RETURNING || !(Number.isInteger(opening)
                && opening > 0))
            {
                throw new RangeError(`pages: opening ${opening} is not another's`);
            }
            breakLock(opening);
            return reclaim(opening, recorded);
        },
        /**
         * This opening ends of its own: the pages it took and never placed given
         * back, as for one said gone, and its repair taken off the identity's
         * table. Pages placed are the memory's, as they were. Calls after it throw.
         * Never refuses: a thread fenced changes nothing (its gone gave its pages
         * back), and a second close does nothing.
         */
        close(){
            if (closed)
            {
                return;
            }
            if (!identity.fenced())
            {
                reclaim(id, ()=>false);
            }
            unrepair();
            looks.close();
            closed = true;
        },
        lookIn(){
            if (looks.mine())
            {
                return false;
            }
            // Another opening of this thread's may have closed, and parted its slot.
            looks.enter(looks.join());
            return true;
        },
        lookOut: ()=>looks.leave(identity.place - 1),
        looksTicket: ()=>looks.ticket(),
        looksPassed: ticket=>looks.passed(ticket, identity.place - 1),
        demand: ()=>Atomics.load(head, H_DEMAND),
        want: wanted=>{
            Atomics.add(head, H_DEMAND, wanted);
            wanting();
        },
        wants: ()=>Atomics.load(head, H_WANTS),
        wantsAt: ()=>({ buffer: /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (head.buffer)),
            index: head.byteOffset / 4 + H_WANTS }),
        onWanted(answer, inWait){
            let live = true;
            if (inWait !== undefined)
            {
                keeperHere = inWait;
                answeredWant = Atomics.load(head, H_WANTS) - 1 | 0;
            }
            const notHere = ()=>{
                if (keeperHere === inWait)
                {
                    keeperHere = null;
                }
            };
            // A memory not shared has no other thread to want, and no wait on its words.
            const waitAsync = /** @type {any} */ (Atomics).waitAsync;
            if (!isShared(head.buffer) || typeof waitAsync !== 'function')
            {
                return notHere;
            }
            let seen = Atomics.load(head, H_WANTS);
            const sleep = ()=>{
                if (!live)
                {
                    return;
                }
                const waited = waitAsync(head, H_WANTS, seen);
                // Moved while it answered: answered after a turn of the loop, never at once. Those
                // that wait want again at each look, an answer itself wakes them, and what they
                // wait for may be a call of another thread's that only this loop serves.
                const wakes = waited.async ? waited.value : nextTurn() ?? Promise.resolve();
                // Nothing here keeps a thread of Node's: a wait counted is for the turns.
                TURNS !== null && hold();
                wakes.then(woken);
            };
            // Read before the answer: a want risen while it answers is answered next.
            const woken = ()=>{
                TURNS !== null && letGo();
                if (!live)
                {
                    return;
                }
                seen = Atomics.load(head, H_WANTS);
                try
                {
                    answer();
                }
                finally
                {
                    sleep();
                }
            };
            sleep();
            return ()=>{
                live = false;
                notHere();
                Atomics.notify(head, H_WANTS);
            };
        },
        met: given=>{
            const taken = lower(H_DEMAND, given);
            lower(H_TAKERS, Atomics.load(head, H_TAKERS) - Atomics.load(head, H_DEMAND));
            return taken;
        },
        takersDemand: ()=>Atomics.load(head, H_TAKERS),
        withRoom(wanted, take, refused, a, b, until = Infinity){
            check();
            takesApart = false;
            const got = take(a, b);
            if (got !== null)
            {
                return got;
            }
            for (;;)
            {
                try
                {
                    return waitRoomFor(wanted, take, refused, a, b, until);
                }
                catch (e){
                    if (!(e instanceof RoomRefused))
                    {
                        throw e;
                    }
                    if (!self.more(wanted, 'refused'))
                    {
                        noteRefused(2, wanted);
                        throw e;
                    }
                }
                const now = take(a, b);
                if (now !== null)
                {
                    return now;
                }
            }
        },
        askRun(length){
            check();
            whole('pages', 'a run asked of', length, 1, count);
            // One run is asked at a time: a taker that waits for one before this comes first,
            // and one that waits inside a section before any outside.
            const inside = turn !== 0 && insideAny();
            if (anyWaits() && before(true, inside) > 0)
            {
                return 0;
            }
            // The slot passes in one step from an ask that gives way to this one: to a taker
            // that waits, one nobody waits for, or, from outside every section, one that no
            // pages are chosen for while this taker holds some up; to any, one past its bound.
            const last = self.run();
            const asker = Atomics.load(head, H_RUN_BY);
            const by = waitsForRun(asker);
            // This thread's own of before, by its keeper or a wait around this one: it stands here,
            // so nobody waits for that one now, whatever its entry says.
            const own = asker === id;
            const way = last !== null && turn !== 0 && (by < 0 || own
                || (inside && last.page < 0 && Atomics.load(head, by + H_INSIDE) === 0));
            const late = last !== null && !way && overdue();
            const passed = last !== null && (way || late) && holdRun(last.generation);
            if (passed)
            {
                Atomics.add(head, way ? H_GAVE_WAY : H_OVERDUE, 1);
            }
            // Claimed held, its words written, its length published last: a space
            // reads the length first, so it never meets a new length with an old
            // generation, nor a refusal of its own wiped by the words made anew.
            if (!passed && Atomics.compareExchange(head, H_RUN, 0, -id) !== 0)
            {
                return 0;
            }
            // 0 is no ask's: a generation that wraps to it moves on past it.
            let generation = (Atomics.add(head, H_RUN_GEN, 1) + 1) | 0;
            if (generation === 0)
            {
                generation = (Atomics.add(head, H_RUN_GEN, 1) + 1) | 0;
            }
            Atomics.store(head, H_RUN_BY, id);
            Atomics.store(head, H_RUN_AT, 0);
            Atomics.store(head, H_RUN_WHY, generation << WHY_BITS);
            Atomics.store(head, H_RUN_REFUSED, generation << REFUSED_BITS);
            Atomics.store(head, H_RUN_FLOOR, generation << floorBits);
            Atomics.store(head, H_RUN_SEEN, 0);
            Atomics.store(head, H_RUN_SINCE, Date.now() | 0);
            Atomics.store(head, H_RUN, length);
            // The spaces answer it at their next slow path: one asleep is woken to.
            self.ringRoom();
            wanting();
            return generation;
        },
        runRefused: generation=>runRefusal(generation),
        runAsks: generation=>Atomics.load(head, H_RUN) > 0
            && Atomics.load(head, H_RUN_GEN) === generation && Atomics.load(head, H_RUN_BY) === id,
        dropRun(){
            if (Atomics.load(head, H_RUN_BY) === id)
            {
                letGoRun(Atomics.load(head, H_RUN_GEN));
            }
        },
        run(){
            // The length first: published last by `askRun`, it comes with its generation.
            const length = Atomics.load(head, H_RUN);
            if (length <= 0)
            {
                return null;
            }
            const generation = Atomics.load(head, H_RUN_GEN);
            const chosen = Atomics.load(head, H_RUN_AT);
            return { length, page: chosen === 0 ? -1 : first + chosen - 1, generation,
                toKeeper: (Atomics.load(head, H_RUN_WHY) & RUN_TO_KEEPER) !== 0,
                floor: first + (Atomics.load(head, H_RUN_FLOOR) & (1 << floorBits) - 1) };
        },
        chooseRun(generation, page, keepers = false){
            const index = whole('pages', 'a page', page) - first;
            const length = Atomics.load(head, H_RUN);
            if (!(index >= 0 && index + length <= count))
            {
                throw new RangeError(`pages: a run of ${length} chosen at 0x${page.toString(16)},`
                    + ' outside the account');
            }
            Atomics.compareExchange(head, H_RUN_AT, 0, index + 1);
            // Chosen for an ask let go of meanwhile: none of the next's. Nor a space's choice of
            // one left to the keeper since the space read it: the frames that did not go.
            if (Atomics.load(head, H_RUN_GEN) !== generation
                || (!keepers && (Atomics.load(head, H_RUN_WHY) & RUN_TO_KEEPER) !== 0))
            {
                Atomics.compareExchange(head, H_RUN_AT, index + 1, 0);
                return -1;
            }
            const chosen = Atomics.load(head, H_RUN_AT);
            return chosen === 0 ? -1 : first + chosen - 1;
        },
        unchooseRun(generation, page, past){
            // The floor first: the next to choose looks past the page in the way.
            const floor = Atomics.load(head, H_RUN_FLOOR) & (1 << floorBits) - 1;
            // One weighed by the homes it lies on says nothing of the runs below it (`runFor`):
            // counted, till as many had a page in the way that the lowest is taken.
            const next = homes.count > 0 && floor < RUNS_WEIGHED ? Math.min(past - first, floor + 1)
                : past - first;
            if (!sayRun(H_RUN_FLOOR, floorBits, generation, higher, next))
            {
                return;
            }
            // Its looks cleared before the choice: the next choice counts its own.
            Atomics.store(head, H_RUN_SEEN, 0);
            Atomics.compareExchange(head, H_RUN_AT, page - first + 1, 0);
        },
        seeRun(generation, page){
            const chosen = page - first + 1;
            if (Atomics.load(head, H_RUN_GEN) !== generation
                || Atomics.load(head, H_RUN_AT) !== chosen)
            {
                return false;
            }
            Atomics.add(head, H_RUN_SEEN, 1);
            // Chosen again meanwhile (its looks cleared first): the look is not this
            // choice's, taken back.
            if (Atomics.load(head, H_RUN_AT) !== chosen || Atomics.load(head, H_RUN_GEN)
                !== generation)
            {
                Atomics.sub(head, H_RUN_SEEN, 1);
                return false;
            }
            return true;
        },
        runSeen: generation=>Atomics.load(head, H_RUN_GEN) === generation
            && Atomics.load(head, H_RUN_SEEN) >= spacesHolding(),
        refuseRun(generation, why, every = false){
            // For every space at once (`every`): a thread that read them all (`framer`).
            if (sayRun(H_RUN_WHY, WHY_BITS, generation, either, why)
                && sayRun(H_RUN_REFUSED, REFUSED_BITS, generation, more, every ? spaces : 1))
            {
                self.ringRoom();
            }
        },
        joinSpace: (headAt = -4)=>{
            check();
            whole('pages', 'a space\'s head', headAt, -4, 2 ** 34 - 8);
            if (headAt % 4 !== 0)
            {
                throw new RangeError(`pages: a space's head at ${headAt}, not a word's place`);
            }
            // Under the lock, as an end: the word's epoch moved on before the word is
            // taken, so an end of the word's space before - resumed, late - finds it moved
            // and does nothing, whatever the word holds after.
            let space = -1;
            lockAccount();
            for (let place = 0; place < spaces && space < 0; place++)
            {
                if (Atomics.load(head, H_SPACE_AT + place) === 0)
                {
                    const word = H_SPACE_AT + 2 * spaces + place;
                    // A bounded word: it holds an epoch below `epochs`, never past 2^31 - 1.
                    const epoch = (Atomics.load(head, word) + 1) % epochs;
                    Atomics.store(head, word, epoch);
                    Atomics.store(head, H_SPACE_AT + 3 * spaces + place, headAt / 4 + 1);
                    Atomics.store(head, H_SPACE_AT + place, -id);
                    space = epoch * spaces + place;
                }
            }
            unlockOwned(head, H_LOCK, identity);
            if (space < 0)
            {
                throw new RangeError(`pages: all ${spaces} spaces of frames the account has`
                    + ' words for are open');
            }
            return space;
        },
        joined: space=>{
            check();
            const word = spaceWord(space);
            const was = Atomics.load(head, word);
            if (was < 0 && !ended(space))
            {
                Atomics.compareExchange(head, word, was, 1);
            }
        },
        unjoin: opening=>{
            whole('pages', 'an opening', opening, 1, 2 ** 31 - 1);
            let freed = 0;
            for (let space = 0; space < spaces; space++)
            {
                if (Atomics.compareExchange(head, H_SPACE_AT + space, -opening, 0) === -opening)
                {
                    Atomics.store(head, H_SPACE_AT + 3 * spaces + space, 0);
                    freed++;
                }
            }
            return freed;
        },
        endSpace: space=>{
            const charge = chargeOf(space);
            // Under the lock, the charge off before the word is freed: a commit sees
            // the space open with its charge or ended with none, and a space that
            // joins the word next finds no charge of the last. A give back meanwhile
            // finds its word moved, looks again and finds the space ended. Only an open
            // space of this epoch: an end again - resumed, or of an opening that saw it
            // under way - does nothing, the word free or another's.
            lockAccount();
            if (!ended(space))
            {
                Atomics.store(head, charge, 0);
                Atomics.store(head, headOf(space), 0);
                Atomics.store(head, spaceWord(space), 0);
            }
            unlockOwned(head, H_LOCK, identity);
        },
        commit: (space, frames, past = false, taking = 0)=>{
            // The space and the count checked before the lock is taken: a throw inside
            // would keep it.
            const charge = chargeOf(space);
            framesWhole(frames);
            const limitNow = Atomics.load(head, H_COMMIT_LIMIT);
            // Its own pages counted only where they can matter: with the limit nearer than all
            // of them would bring it.
            const near = !past && limitNow !== 0
                && committed() + frames > limitNow - count - SWAPPED;
            let most = near ? framesMost(limitNow, taking) : limitNow;
            // Refused for good by pages on their way back, a program that frees as it takes
            // would fail; let through, its map finds no page yet and waits for them.
            if (near && committed() + frames > most && committed() + frames <= limitNow)
            {
                most = framesMost(limitNow, taking, takenByOthers());
            }
            lockAccount();
            // The commits one at a time, under the lock; a give back meanwhile only
            // lowers a space's word, so a sum read before it is high, never low: the
            // limit is never passed but by a charge its caller could not refuse (`past`).
            const was = committed();
            // A space ended is charged nothing: refused as past the limit is, under
            // the lock its frames may hold too (no throw inside it).
            const within = (past || limitNow === 0 || was + frames <= most) && !ended(space);
            if (within)
            {
                Atomics.add(head, charge, frames);
            }
            unlockOwned(head, H_LOCK, identity);
            within || past || ended(space) || noteRefused(1, frames);
            return within;
        },
        uncommit: (space, frames)=>{
            check();
            const charge = chargeOf(space);
            framesWhole(frames);
            // One step on the space's word, no lock: lowering a charge never passes the
            // limit, so it never waits and never meets a lock held. Its space ended
            // meanwhile (its word set to 0): nothing to give back.
            for (let was = Atomics.load(head, charge); !ended(space);
                was = Atomics.load(head, charge))
            {
                if (was < frames)
                {
                    throw new RangeError(`pages: space ${space} is charged ${was} frames, not`
                        + ` ${frames} to give back`);
                }
                if (Atomics.compareExchange(head, charge, was, was - frames) === was)
                {
                    return;
                }
            }
        },
        commitNow: (space, frames)=>{
            const charge = chargeOf(space);
            framesWhole(frames);
            // The space's charge from its words, under the account's lock as a commit
            // adds to it; its give backs are its frames', which its repair holds the
            // frames' lock against. An ended space keeps none, and its word is not its.
            lockAccount();
            if (!ended(space))
            {
                Atomics.store(head, charge, frames);
            }
            unlockOwned(head, H_LOCK, identity);
        },
        committedNow: committed,
        get limit(){
            return Atomics.load(head, H_COMMIT_LIMIT);
        },
        get floor(){
            return Atomics.load(head, H_FLOOR);
        },
        get heldBack(){
            return Atomics.load(head, H_BACK);
        },
        setHeldBack(pagesBack){
            whole('pages', 'a count of pages held back', pagesBack, 0, count);
            if (!keepsBack && pagesBack > 0)
            {
                throw new Error('pages: an account opened to hold none back is told to');
            }
            refloor(H_BACK, pagesBack - Atomics.load(head, H_BACK));
            Atomics.store(head, H_MADE, Date.now() | 0);
        },
        more(wanted, cause = 'refused'){
            const back = Atomics.load(head, H_BACK);
            if (back === 0)
            {
                return false;
            }
            const out = Math.min(back, Math.max(wanted, MORE));
            refloor(H_BACK, -out);
            noteOut(LET_OUT.indexOf(cause), out);
            self.ringRoom();
            return true;
        },
        setFloor(pagesKept){
            whole('pages', 'a floor of the cache', pagesKept, 0, count);
            if (!floored && pagesKept > 0)
            {
                throw new Error('pages: an account opened with no floor is given none');
            }
            refloor(H_FLOOR, pagesKept - Atomics.load(head, H_FLOOR));
        },
        cached(by){
            floored && refloor(H_CACHED, by);
        },
        cacheTakes(on){
            cacheTakes = on;
        },
        cachedNone(){
            floored && refloor(H_CACHED, -Atomics.load(head, H_CACHED));
        },
        overFloor: ()=>(floored ? Math.max(0, Atomics.load(head, H_CACHED)
            - Atomics.load(head, H_FLOOR)) : Infinity),
        setLimit: limitNow=>{
            whole('pages', 'a commit limit', limitNow, 0, 2 ** 31 - 1);
            Atomics.store(head, H_COMMIT_LIMIT, limitNow);
        },
        hold: (space, delta)=>{
            holdSpace(space, delta, false);
        },
        holdNow: (space, held)=>{
            holdSpace(space, held + 1, true);
        },
        heldBy: space=>(ended(space) ? 0 : Math.max(0, Atomics.load(head, spaceWord(space)) - 1)),
        heldByOthers: space=>{
            let held = 0;
            // -1: no space's, a taker's that is none.
            const own = space < 0 ? -1 : spaceWord(space);
            for (let other = H_SPACE_AT; other < H_SPACE_AT + spaces; other++)
            {
                const word = Atomics.load(head, other);
                held += other !== own && word > 0 ? word - 1 : 0;
            }
            return held;
        },
        share: ()=>{
            let open = 0;
            for (let space = 0; space < spaces; space++)
            {
                open += Atomics.load(head, H_SPACE_AT + space) > 0 ? 1 : 0;
            }
            return Math.floor(count / Math.max(1, open));
        },
        roomSeen: ()=>Atomics.load(head, H_ROOM),
        waitRoom(seen, timeoutMs){
            const deadline = deadlineOf(timeoutMs);
            askKeeperHere();
            return waitFor(head, H_ROOM, seen, H_ROOM_SLEEPS, deadline) !== 'timed-out'
                || Atomics.load(head, H_ROOM) !== seen;
        },
        ringRoom: ()=>{
            rungHere = rungHere + 1 | 0;
            Atomics.add(head, H_ROOM, 1);
            wake(head, H_ROOM, H_ROOM_SLEEPS);
        },
        stands: standSaid,
        figures: ()=>{
            // The words are the truth of it: a count beside them would be another
            // record a repair makes again, over what other threads did meanwhile.
            let unplacedNow = 0;
            for (let index = 0; index < total; index++)
            {
                const word = takers[index];
                unplacedNow += word > 0 && word !== RETURNING ? 1 : 0;
            }
            let open = 0;
            let held = 0;
            for (let space = 0; space < spaces; space++)
            {
                const word = Atomics.load(head, H_SPACE_AT + space);
                open += word > 0 ? 1 : 0;
                held += word > 0 ? word - 1 : 0;
            }
            let touched = 0;
            let touchedFree = 0;
            for (let word = 0; word << 5 < count; word++)
            {
                const past = count - (word << 5);
                const ever = Atomics.load(once, word) & (past >= 32 ? -1 : (1 << past) - 1);
                touched += bitsOf(ever);
                touchedFree += bitsOf(ever & ~Atomics.load(used, word));
            }
            let roomTouched = 0;
            for (let slot = 0; slot < room; slot++)
            {
                roomTouched += (Atomics.load(charges, slot) & TOUCHED) !== 0 ? 1 : 0;
            }
            return { refused: refusedNow(), touched, touchedFree, roomTouched,
                lockedBy: Atomics.load(head, H_LOCK),
                locksBroken: Atomics.load(head, H_BROKEN),
                reclaimed: Atomics.load(head, H_RECLAIMED),
                unplaced: unplacedNow, demand: Atomics.load(head, H_DEMAND),
                spaces: open, held, committed: committed(),
                limit: Atomics.load(head, H_COMMIT_LIMIT),
                floor: Atomics.load(head, H_FLOOR), cached: Atomics.load(head, H_CACHED),
                heldBack: Atomics.load(head, H_BACK), letOut: letOutNow(),
                floorLacks: lackNow(), floorStops: Atomics.load(head, H_FLOOR_STOPS),
                runsGaveWay: Atomics.load(head, H_GAVE_WAY),
                runsOverdue: Atomics.load(head, H_OVERDUE), longWaits: longNow() };
        },
        taken: page=>page >= first && page < first + total
            && Atomics.load(takers, page - first) !== 0,
        withheld(page){
            readKept();
            return self.taken(page) || intoKept(page - first, 1);
        },
        framed: page=>page >= first && page < first + count
            && isFramed(Atomics.load(takers, page - first)),
        returnShared(page, forget){
            check();
            if (Atomics.load(head, BINDING_LOCK) !== id)
            {
                throw new Error('pages: a shared return requires the binding lock');
            }
            if (page !== null)
            {
                const index = whole('pages', 'a returning page', page, first, first + count - 1)
                    - first;
                Atomics.store(head, H_RETURN, index + 1);
                if (Atomics.compareExchange(takers, index, PLACED, RETURNING) !== PLACED)
                {
                    Atomics.store(head, H_RETURN, 0);
                    return false;
                }
            }
            const pending = Atomics.load(head, H_RETURN) - 1;
            if (pending >= 0)
            {
                // A stale journal alone carries no right to give a page.
                // A stopped return may already have handed it back.
                if (Atomics.load(takers, pending) === RETURNING)
                {
                    forget(first + pending);
                    if (!self.retake(first + pending, RETURNING))
                    {
                        throw new Error('pages: interrupted shared return lost its mark');
                    }
                    self.give(first + pending);
                }
                Atomics.store(head, H_RETURN, 0);
            }
            return true;
        },
        frameShared(page, place){
            check();
            return Atomics.load(head, BINDING_LOCK) === id
                && Number.isInteger(place) && place >= 0 && place < spaces
                && Number.isInteger(page) && page >= first && page < first + count
                && Atomics.compareExchange(takers, page - first, PLACED,
                    framedBy(place)) === PLACED;
        },
        unframe(page, place, take = false){
            check();
            const mark = framedBy(place);
            return Number.isInteger(place) && place >= 0 && place < spaces
                && Number.isInteger(page) && page >= first && page < first + count
                && Atomics.compareExchange(takers, page - first, mark, take ? id : PLACED) === mark;
        },
        framer: page=>{
            const word = page >= first && page < first + count
                ? Atomics.load(takers, page - first) : 0;
            return isFramed(word) ? word - FRAMED : -1;
        },
        hand: ()=>Atomics.add(head, H_CLOCK, 1) >>> 0,
        /**
         * What the watch of pages given back did on every thread of the run (`watchLeft`): how
         * many were signed, looked at as they were taken again and found written; null with none.
         */
        watched: ()=>(watch === null ? null : { given: Atomics.load(watch, 0),
            looked: Atomics.load(watch, 1), found: Atomics.load(watch, 2) }),
        spare(){
            const pagesSaid = Atomics.load(head, H_SPARE);
            const who = Atomics.load(head, H_GIVER);
            return pagesSaid > 0 && who !== 0 && identity.identities.live(who) ? pagesSaid : 0;
        },
        setSpare: (pagesNow, storage = 0, memoryHeld = 0, stays = 0)=>{
            Atomics.store(head, H_REFUSED + 13, storage);
            Atomics.store(head, H_REFUSED + 14, memoryHeld);
            Atomics.store(head, H_REFUSED + 15, stays);
            whole('pages', 'a count of pages spare', pagesNow, 0, 2 ** 31 - 1);
            Atomics.store(head, H_GIVER, id);
            // None any more is an answer too: a taker that waits for it is told now.
            if (Atomics.exchange(head, H_SPARE, pagesNow) > 0 && pagesNow === 0)
            {
                self.ringRoom();
            }
        },
        weighedAnew(frames){
            return committed() + frames <= Atomics.load(head, H_COMMIT_LIMIT) && giverAnew();
        },
        answered(want){
            publish(head, H_ANSWERED, want, H_ANSWERED_SLEEPS);
        },
        coming(place = -1, here = false){
            let pagesComing = 0;
            for (let n = place < 0 ? 0 : place; n < (place < 0 ? spaces : place + 1); n++)
            {
                const there = here && self.waitedIn(n) ? null : self.spaceAt(n);
                if (there !== null)
                {
                    const its = new Int32Array(bufferTo(memory, there.at
                        + (SPACE_KINDS + KIND_WRITING + 1) * 4), there.at,
                    SPACE_KINDS + KIND_WRITING
                        + 1);
                    pagesComing += Math.max(0, Atomics.load(its, SPACE_GIVING))
                        + Atomics.load(its, SPACE_KINDS + KIND_EVICTING)
                        + Atomics.load(its, SPACE_KINDS + KIND_WRITING);
                }
            }
            return pagesComing;
        },
        settledBy(settle){
            settles = settle;
        },
        insideBy(opening, place, inside, heldBy = ()=>[]){
            if (inside === null)
            {
                sections.delete(opening);
                return;
            }
            sections.set(opening, { place, inside, heldBy });
        },
        heldHere(place){
            for (const one of sections.values())
            {
                if (one.place === place && one.inside())
                {
                    return true;
                }
            }
            return false;
        },
        seeWaited(){
            waitedCount = 0;
            for (let place = 0; anyWaits() && place < HERE; place++)
            {
                const entry = hereAt(place);
                const who = Atomics.load(head, entry);
                const there = who !== 0 && who !== id && Atomics.load(head, entry + 1) !== 0
                    && identity.identities.live(who);
                for (let n = 0; n < (there ? INSIDE_MOST : 0); n++)
                {
                    const inside = Atomics.load(head, entry + H_INSIDE + n);
                    if (inside !== 0)
                    {
                        waitedAt[waitedCount++] = inside;
                    }
                }
            }
        },
        waitedIn(place){
            for (let n = 0; n < waitedCount; n++)
            {
                if (waitedAt[n] === place + 1 || waitedAt[n] === -1)
                {
                    return true;
                }
            }
            return waits > 0 && self.heldHere(place);
        },
        heldUp(){
            heldNow = true;
            // Said first, the others' word read after: the last of a circle to say it sees it.
            sayHeld(1);
            return insideAny() && circled();
        },
        filed: ()=>Atomics.load(head, H_FILED) !== 0,
        haveFile(){
            Atomics.store(head, H_FILED, 1);
        },
        apart(){
            takesApart = true;
        },
        late(){
            let waiting = 0;
            for (let place = 0; place < HERE; place++)
            {
                const entry = hereAt(place);
                // Read once: it may leave its entry between two looks, and nobody is no thread.
                const who = Atomics.load(head, entry);
                waiting += who !== 0 && Atomics.load(head, entry + 1) !== 0
                    && identity.identities.live(who) ? Atomics.load(head, entry + 3) : 0;
            }
            return waiting;
        },
        wantedRun(){
            const run = self.run();
            return run !== null && run.page < 0
                && (Atomics.load(head, H_RUN_WHY) & RUN_NOT_KEPT) === 0 ? run : null;
        },
        putOutChosen(){
            // Inside a section its put-outs would wait for that section's own end.
            if (giver === null || insideAny())
            {
                return;
            }
            // Once to put out, once to settle what no reader keeps.
            for (let look = 0, run = self.run(); look < 2 && run !== null && run.page >= 0; look++)
            {
                giver(run.length, run);
                run = self.run();
            }
        },
        keeperRun(generation, says, free = 0, most = 0){
            if (says === 'making')
            {
                sayRun(H_RUN_WHY, WHY_BITS, generation, either, RUN_KEEPING);
                return;
            }
            const alone = (Atomics.load(head, H_RUN_WHY) & RUN_TO_KEEPER) !== 0;
            sayRun(H_RUN_WHY, WHY_BITS, generation, without, RUN_KEEPING | RUN_TO_KEEPER);
            // None of its bodies alone: with frames beside them it may be, looked for again.
            if (says === 'none' && alone)
            {
                wanting();
            }
            else if (says === 'none')
            {
                Atomics.store(head, H_FOUND_FREE, free);
                Atomics.store(head, H_FOUND_MOST, most);
                Atomics.store(head, H_FOUND, generation);
                sayRun(H_RUN_WHY, WHY_BITS, generation, either, RUN_NOT_KEPT);
            }
            self.ringRoom();
        },
        step: ()=>{
            Atomics.add(head, H_STEPS, 1);
        },
        spaceAt: place=>{
            whole('pages', 'a space\'s place', place, 0, spaces - 1);
            // The epoch read on both sides of the head's place: a space ended and another
            // joined between is read again, never one's epoch with the other's head.
            for (;;)
            {
                const epoch = Atomics.load(head, H_SPACE_AT + 2 * spaces + place);
                const held = Atomics.load(head, H_SPACE_AT + place);
                const headAt = Atomics.load(head, H_SPACE_AT + 3 * spaces + place) >>> 0;
                if (Atomics.load(head, H_SPACE_AT + 2 * spaces + place) !== epoch)
                {
                    continue;
                }
                return held > 0 && headAt !== 0
                    ? { space: epoch * spaces + place, at: (headAt - 1) * 4 } : null;
            }
        },
        giveBy: (give, spaceless = false)=>{
            spaceless ? spacelessGiver = give : ownGiver = give;
            giver = ownGiver ?? spacelessGiver;
        },
        free: ()=>Math.max(0, freeNow() - (anyWaits() ? before(false) : 0)),
    };
    const looks = openQuiet({ ...identity.identities.looks, identity });
    // Said gone through this thread's table, the pages' repair runs too.
    const unrepair = identity.identities.onGone(id, opening=>{
        if (opening !== id)
        {
            self.gone(opening);
        }
    }, false, 'the pages');
    return self;
}

/**
 * An arena (`arena.js`'s `Arena`) whose ranges are runs of pages of `pages`: what a
 * keeper opened on it (`openKeeper`'s `memory`) holds lies in the pages every other
 * taker of the memory takes from, under one account, the memory as long as what is
 * given. A range is whole pages; one of a page given before is zeroed as it is taken.
 *
 * @param {WebAssembly.Memory} memory  the memory the pages are of
 * @param {Pages} pages
 * @param {number} [mark]  what its pages are placed with (`placed`): -2 or less, an
 *     owner's own, where `end` is to find them; -1 (placed, no one's) by default
 * @returns {import('./arena.js').Arena & { end: () => void,
 *     mayAsk: () => boolean, more: (bytes: number) => boolean,
 *     extend: (offset: number, from: number, to: number) => boolean }}
 *     `ask(bytes)`: a range `take` refused asked of the spaces of frames as a run of
 *     pages (`askRun`), not waited for: a later take finds it made. Null while it is
 *     asked, or another run is; once the spaces refused it, the refusal in words, the
 *     ask let go of. `wanted()`: the pages the account's demand and a run no space chose
 *     yet want, which its user (a keeper) gives as the spaces do, `gave(pages)` taking
 *     those off the demand and ringing the room bell, `spare(pages)` saying what it may
 *     give (`setSpare`), `step()` that it works on it still; `onWanted(answer)`,
 *     `answer` run on its user's thread each time
 *     the want rises, and `wantsAt()`, the word that moves then (`Pages.onWanted`)
 */
// ponytail: a range smaller than a page takes a whole one; a placer inside pages if a
// keeper's small ranges are found to weigh.
export function pageArena(memory, pages, mark = PLACED, cache = false){
    // Checked here, not at the first take: a take refused after its pages were taken
    // would hold them.
    if (mark !== PLACED)
    {
        whole('pages', 'an arena\'s mark\'s size', -mark, 2, MARK_MOST);
    }
    /** The memory's bytes, as far as a take last needed them (`viewReaching`). */
    let memoryBytes = new Uint8Array(bufferTo(memory, 0));
    /** The generation of the run this arena asked (`ask`), 0 for none. */
    let asked = 0;
    /** `runOver`'s work: the words of the spaces' frames are read in it. @type {NonNullable<import('./arena.js').Arena['runOver']>} */
    const runOver = (length, ranges, into, frames = true)=>{
        // Whose each page is: a range's number, no range's, or a frame's that can go, which
        // its space puts out once the run is chosen. One pinned is told before a body leaves.
        const none = -1;
        const frame = -2;
        const owner = new Int32Array(pages.count).fill(none);
        const kindOf = runKinds(pages);
        pages.seeWaited();
        let most = -1;
        for (let i = 0; i < ranges.length; i += 3)
        {
            const from = Math.floor(ranges[i] / PAGE_BYTES) - pages.first;
            const to = Math.ceil((ranges[i] + ranges[i + 1]) / PAGE_BYTES) - pages.first;
            owner.fill(ranges[i + 2], Math.max(0, from), Math.max(0, to));
            most = Math.max(most, ranges[i + 2]);
        }
        // The pages that go with each number, and how many of them the run weighed holds.
        const weighs = new Int32Array(most + 1);
        const inside = new Int32Array(most + 1);
        for (let i = 0; i < ranges.length; i += 3)
        {
            weighs[ranges[i + 2]] += Math.ceil(ranges[i + 1] / PAGE_BYTES);
        }
        // A run on the homes of mapped frames keeps those away: dearer than a page that leaves.
        const wanted = homesWanted(pages);
        const costOf = (/** @type {number} */ index)=>(wanted?.(pages.first + index)
            ? HOME_COST : 0);
        let best = -1;
        let least = Infinity;
        let goes = 0;
        for (let index = 0, start = 0; index < pages.count; index++)
        {
            const kind = owner[index] === none && pages.taken(pages.first + index)
                ? (frames ? kindOf(pages.first + index) : 1) : 0;
            if (kind <= 0 && owner[index] === none && pages.taken(pages.first + index))
            {
                owner[index] = frame;
            }
            // A page in the way ends every run over it.
            const past = kind > 0 ? index : index - length;
            for (; start <= past; start++)
            {
                const its = start < index ? owner[start] : none;
                goes -= its === frame ? 1 : its >= 0 && --inside[its] === 0 ? weighs[its] : 0;
                goes -= start < index ? costOf(start) : 0;
            }
            if (kind > 0)
            {
                continue;
            }
            const its = owner[index];
            goes += its === frame ? 1 : its >= 0 && inside[its]++ === 0 ? weighs[its] : 0;
            goes += costOf(index);
            if (index - start + 1 === length && goes < least)
            {
                best = start;
                least = goes;
            }
        }
        into.clear();
        const end = best < 0 ? best : best + length;
        for (let index = best; index < end; index++)
        {
            if (owner[index] >= 0)
            {
                into.add(owner[index]);
            }
        }
        return best < 0 ? -1 : (pages.first + best) * PAGE_BYTES;
    };
    /** Whether it is the cache's in an account with a floor for it: its pages are counted. */
    const floored = cache && pages.floor > 0;
    /** `take`'s. @param {number} bytes @param {number} align @param {number} room @param {boolean} stays */
    const takeRange = (bytes, align, room, stays)=>{
        if (!(Number.isInteger(bytes) && bytes > 0 && Number.isInteger(Math.log2(align))))
        {
            return -1;
        }
        const length = Math.ceil(bytes / PAGE_BYTES);
        // A coarser alignment than a page: a run that starts on one.
        const unit = Math.max(align, PAGE_BYTES) / PAGE_BYTES;
        // A range that will grow: at the bottom of a free run of its room, or of half of it and
        // so on, above the lowest pages frames take first.
        let run = null;
        let longest = Infinity;
        const beside = pages.homes > 0;
        // What never moves is given no room to grow beside homes: it lies closest there.
        let free = stays && beside ? length : Math.ceil(room / PAGE_BYTES);
        let among = false;
        while (run === null && free > length)
        {
            const page = pages.roomToGrow(free, unit, among);
            run = page === null ? null : pages.takeAt(page, length);
            // One walk of all says how long a run there is: none is made for a longer.
            const most = page === null && !beside ? pages.longestSeen() : free;
            longest = page === null && !beside ? most : longest;
            free = Math.floor(free / 2);
            while (free > most)
            {
                free = Math.floor(free / 2);
            }
            // Beside a program's homes while there is room worth it, then among them.
            if (beside && !among && free < Math.max(length, GROW_LEAST))
            {
                among = true;
                free = Math.ceil(room / PAGE_BYTES);
            }
        }
        // None as long in the whole account, nor one kept for who asked: no second walk.
        if (run === null && longest < length && pages.run() === null)
        {
            return -1;
        }
        run ??= pages.takeRun(length, unit, stays ? 'stays-here' : 'moves');
        if (run === null)
        {
            return -1;
        }
        const start = run.page;
        // Indexed: an iterator of the array is an object a take makes where the
        // engine does not elide it (Node 26).
        const given = run.given;
        for (let i = 0; i < given.length; i++)
        {
            const page = given[i];
            if (page >= start && page < start + length)
            {
                memoryBytes = viewReaching(memoryBytes, memory, (page + 1) * PAGE_BYTES);
                zero(memoryBytes, page * PAGE_BYTES, PAGE_BYTES);
            }
        }
        // The keeper records the range as this answers, on the thread that took it:
        // a thread gone there is the keeper gone, and its cache with it.
        pages.placed(start, length, mark);
        // A range taken: the run asked for one is no longer waited for (taken as it,
        // or the memory had room elsewhere), so no pages stay kept for nothing.
        if (asked !== 0)
        {
            if (pages.runAsks(asked))
            {
                pages.dropRun();
            }
            asked = 0;
        }
        return start * PAGE_BYTES;
    };
    /** @type {ReturnType<typeof pageArena>} */
    const self = {
        memory,
        // Its pages are the account's from the take: a range holds them all.
        holds: PAGE_BYTES,
        takesZero: true,
        take(bytes, align = PAGE_BYTES, room = bytes, stays = false){
            if (!floored)
            {
                return takeRange(bytes, align, room, stays);
            }
            pages.cacheTakes(true);
            try
            {
                return takeRange(bytes, align, room, stays);
            }
            finally
            {
                pages.cacheTakes(false);
            }
        },
        mayAsk: ()=>pages.run() === null && pages.heldByOthers(-1) > 0,
        more: bytes=>pages.more(Math.ceil(bytes / PAGE_BYTES), 'body'),
        extend(offset, from, to, asIs = false, /** @type {number[]} */ zeroAt = NOT_ASKED){
            const page = (offset + from) / PAGE_BYTES;
            const length = (to - from) / PAGE_BYTES;
            if (!(Number.isInteger(page) && Number.isInteger(length) && length > 0))
            {
                throw new RangeError(`pages: an arena's range extended from ${from} to ${to}`
                    + ` bytes of ${offset}: whole pages`);
            }
            floored && pages.cacheTakes(true);
            let run;
            try
            {
                run = pages.takeAt(page, length);
            }
            finally
            {
                floored && pages.cacheTakes(false);
            }
            if (run === null)
            {
                return false;
            }
            // Given back where it cannot be placed: a page taken here is no one's else.
            try
            {
                const given = run.given;
                for (let i = asIs ? given.length : 0; i < given.length; i++)
                {
                    memoryBytes = viewReaching(memoryBytes, memory, (given[i] + 1) * PAGE_BYTES);
                    zero(memoryBytes, given[i] * PAGE_BYTES, PAGE_BYTES);
                }
                if (zeroAt !== NOT_ASKED)
                {
                    for (let k = 0; k < length; k++)
                    {
                        given.includes(page + k) || zeroAt.push((page + k) * PAGE_BYTES);
                    }
                }
                pages.placed(page, length, mark);
            }
            catch (e){
                floored && pages.cached(-length);
                for (let k = 0; k < length; k++)
                {
                    pages.give(page + k);
                }
                throw e;
            }
            return true;
        },
        ask(bytes){
            const length = Math.ceil(bytes / PAGE_BYTES);
            if (asked !== 0 && pages.runAsks(asked))
            {
                const why = pages.runRefused(asked);
                if (why === 0)
                {
                    return null;
                }
                // Refused: let go of, so others' runs are asked, and asked again later.
                pages.dropRun();
                asked = 0;
                return runSaid(length, why);
            }
            asked = pages.askRun(length);
            return null;
        },
        give(offset, bytes){
            // Kept from the others first, where the cache falls below its floor by them.
            floored && pages.cached(-Math.ceil(bytes / PAGE_BYTES));
            for (let page = offset / PAGE_BYTES; page < (offset + bytes) / PAGE_BYTES; page++)
            {
                pages.give(page);
            }
        },
        overFloor: ()=>(cache ? pages.overFloor() : Infinity),
        // Whatever arena of the run a host opens its keeper over: its ranges are the cache's.
        forCache: ()=>(cache || pages.floor === 0 ? self : pageArena(memory, pages, mark, true)),
        // The run's memory's one want, which the keeper answers as a giver beside the
        // spaces: the demand. What the spaces have on its way already is not given twice,
        // but for takers it did not come to by their first look.
        wanted: ()=>Math.max(0, pages.demand() - pages.coming(), pages.late()),
        // And a run asked that nobody chose yet, which pages apart do not make.
        wantedRun: ()=>pages.wantedRun(),
        putOutChosen: ()=>pages.putOutChosen(),
        // Places wanted by their address: the homes a program grew over, moved out of as far as
        // there is room elsewhere, and those a frame waits for, which must go.
        homesAhead(){
            const ahead = pages.homesAhead();
            return ahead === null ? null : { at: ahead.page * PAGE_BYTES,
                bytes: ahead.length * PAGE_BYTES };
        },
        placeWanted(){
            const place = pages.placeWanted();
            return place === null ? null : { at: place.page * PAGE_BYTES,
                bytes: place.length * PAGE_BYTES, gently: place.gently };
        },
        homesFrom: pages.homesAt * PAGE_BYTES,
        // `stays`: for what never moves, off all the homes there are.
        beside: (bytes, stays = false)=>(stays ? pages.offHomes(Math.ceil(bytes / PAGE_BYTES))
            : pages.besideHomes(Math.max(GROW_LEAST, Math.ceil(bytes / PAGE_BYTES)))),
        homesEnd: ()=>pages.homesEnd() * PAGE_BYTES,
        placeCleared: ({ at, bytes, gently }, stays)=>pages.placeCleared({ page: at / PAGE_BYTES,
            length: bytes / PAGE_BYTES, gently }, stays),
        keeperRun: (generation, says, free, most)=>pages.keeperRun(generation, says, free, most),
        chooseRun: (generation, offset)=>pages.chooseRun(generation, offset / PAGE_BYTES,
            true) >= 0,
        /**
         * Where `length` pages lie one after another, each free or in one of `ranges` (a byte
         * offset, a length and a number each), what goes for it as little as can be: a range
         * goes whole, all of its number's with it, however few of its pages the run takes. The
         * run's offset, and in `into` the numbers it takes. -1 where there is none. Not `frames`:
         * a page of a space is in the way, for a run its asker takes at once.
         */
        runOver(length, ranges, into, frames = true){
            const began = pages.lookIn();
            try
            {
                return runOver(length, ranges, into, frames);
            }
            finally
            {
                began && pages.lookOut();
            }
        },
        /**
         * Where `length` pages lie one after another, each free or this arena's, with the fewest
         * of its: what a run of them is made of by moving what lies there. -1 where there is none.
         */
        clearable(length){
            let best = -1;
            let least = Infinity;
            let its = 0;
            for (let page = pages.first, start = page; page < pages.first + pages.count; page++)
            {
                const own = pages.placedAs(page) === mark ? 1 : 0;
                if (own === 0 && pages.taken(page))
                {
                    start = page + 1;
                    its = 0;
                    continue;
                }
                its += own;
                if (page - start + 1 > length)
                {
                    its -= pages.placedAs(start++) === mark ? 1 : 0;
                }
                if (page - start + 1 === length && its < least)
                {
                    best = start;
                    least = its;
                }
            }
            return best * (best < 0 ? 1 : PAGE_BYTES);
        },
        /**
         * Where `length` pages lie one after another below a program's homes, each free or this
         * arena's and not one `stays` says never moves, with the fewest of its: -1 where there
         * are none, or where they are all free and nothing is to move.
         */
        clearableLow(length, /** @type {(at: number) => boolean} */ stays){
            // Free already is what is nearly always found: told without a word asked of a body.
            for (let page = pages.first, free = 0; page < pages.homesAt; page++)
            {
                free = pages.taken(page) || pages.placedAs(page) === mark ? 0 : free + 1;
                if (free === length)
                {
                    return -1;
                }
            }
            let best = -1;
            let least = Infinity;
            let its = 0;
            const own = (/** @type {number} */ page)=>(pages.placedAs(page) === mark ? 1 : 0);
            for (let page = pages.first, start = page; page < pages.homesAt && least > 0; page++)
            {
                if (pages.taken(page) && (own(page) === 0 || stays(page * PAGE_BYTES)))
                {
                    start = page + 1;
                    its = 0;
                    continue;
                }
                its += own(page);
                if (page - start + 1 > length)
                {
                    its -= own(start++);
                }
                if (page - start + 1 === length && its < least)
                {
                    best = start;
                    least = its;
                }
            }
            return best < 0 || least === 0 ? -1 : best * PAGE_BYTES;
        },
        homesTop: ()=>(pages.homes > 0 ? pages.homesAt + pages.homes : 0) * PAGE_BYTES,
        taken: offset=>pages.taken(offset / PAGE_BYTES),
        stretchOf(length, own, most, into){
            const cost = new Float64Array(pages.count);
            for (let index = 0; index < pages.count; index++)
            {
                cost[index] = pages.taken(pages.first + index) ? Infinity : 0;
            }
            for (let i = 0; i < own.length; i += 2)
            {
                cost[own[i] / PAGE_BYTES - pages.first] = own[i + 1];
            }
            into.at = -1;
            into.free = 0;
            into.most = 0;
            let least = Infinity;
            let free = 0;
            // The stretch from `from` to the page looked at, as long as `most` lets it be.
            let from = 0;
            let sum = 0;
            // The last `length` pages', and where those without a page in the way begin.
            let its = 0;
            let since = 0;
            for (let index = 0; index < pages.count; index++)
            {
                free = cost[index] === 0 ? free + 1 : 0;
                into.free = Math.max(into.free, free);
                if (cost[index] === Infinity)
                {
                    from = index + 1;
                    sum = 0;
                    since = from;
                    its = 0;
                    continue;
                }
                sum += cost[index];
                its += cost[index] - (index - since >= length ? cost[index - length] : 0);
                while (sum > most)
                {
                    sum -= cost[from++];
                }
                into.most = Math.max(into.most, index + 1 - from);
                if (index + 1 - since >= length && its <= most && its < least)
                {
                    least = its;
                    into.at = (pages.first + index + 1 - length) * PAGE_BYTES;
                }
            }
        },
        gave(given){
            pages.met(given);
            pages.ringRoom();
        },
        spare(spareNow, storage, memoryHeld, stays){
            // Never what its floor keeps: a program would be promised it.
            pages.setSpare(cache ? Math.min(spareNow, pages.overFloor()) : spareNow, storage,
                memoryHeld, stays);
        },
        step(){
            pages.step();
        },
        onWanted(answer, inWait){
            const unwanted = pages.onWanted(answer, inWait);
            pages.movedBy(mark);
            return ()=>{
                pages.movedBy(0);
                unwanted();
            };
        },
        wantsAt: ()=>pages.wantsAt(),
        wants: ()=>pages.wants(),
        answered: want=>pages.answered(want),
        /**
         * Gives back every page placed with this arena's mark: what its user held,
         * once it is closed and nothing reaches its memory any more (a keeper's
         * index, its tables and segments). The page words say whose a page is, so
         * a take keeps no list: one walk of the account at the end. Each page taken
         * again first (`retake`), so a thread that ends inside leaves it its own.
         */
        end(){
            if (!(mark < PLACED))
            {
                throw new RangeError('pages: an arena with no mark of its own has no pages'
                    + ' to find at its end');
            }
            // None of them its any more, those a thread gone counted before it had them too.
            cache && pages.cachedNone();
            for (const page of pages.marked(mark))
            {
                if (pages.retake(page, mark))
                {
                    pages.give(page);
                }
            }
            // A run its user asked and no longer takes.
            pages.dropRun();
        },
    };
    return self;
}
