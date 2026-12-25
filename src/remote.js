/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The keeper reached from a thread that is not its own: what a reader there
 * asks it (`KeeperCalls`) and what an owner of names asks (`own`, `release`),
 * each a request of fixed words and the name's bytes, each answer fixed words
 * read where they lie.
 *
 * The keeper's thread answers with `answerKeeper`. Two things carry the bytes
 * between the threads, and the format is the same over both:
 *
 * - a channel (`serveKeeperChannel`, `openClient` as the carrier): requests
 *   out at once up to its slots, served on the keeper's event loop. For a
 *   thread the keeper's thread never waits on.
 * - a link's calls in place (`keeperWords`, `linkCarrier`): a call the
 *   keeper's thread answers inside any wait of its own on that link, and one
 *   the asking side answers the keeper's calls while it waits for. For a
 *   thread the keeper's thread calls and waits on: over a channel the two
 *   waits would hold each other for good.
 *
 * A request: five little-endian words, then the name's bytes (UTF-8), as many
 * as its fifth word says, and nothing after; it and its answer lie on a
 * four-byte boundary, as both carriers' slots do.
 *
 *     op | a | b | c | name bytes | name...
 *
 *     RESERVE  a: length, b: the identity it is made for (0 for none: `R_OWNER`),
 *              c: flags (`reserveFlags`, the record's own; `F_HELD` for `hold`)
 *     RAISE
 *     DROP
 *     OWN      name: the kind of names an owner is given
 *     RELEASE  name: the owner's prefix, a: the bodies it says it held
 *     ROOM     a: the units of 4 KiB the account wants room for (`makeRoom`), no name
 *     EVICT    a: the page's place in the pages both sides share, in grains (`placeWord`),
 *              b: its length, c: flags
 *              (`reserveFlags`: 0, or the disk for this run)
 *     RESTORE  a: the place where the body is read to, in grains, b: its length
 *     COOL     the body cold now (`Keeper.coolNow`)
 *     DROP_UNDER name: a prefix; every body under it goes, whoever put it (`Keeper.release`)
 *     CLAIM    a: the identity claiming (`Keeper.claim`)
 *     PAGE_OUT, PAGE_IN  a frame's page to the run's page file and back (`Keeper.openPageFile`):
 *              a and b as EVICT's. Not EVICT: a frame lies in a slot, never among the bodies
 *     PAGE_DROP  its copy there dropped
 *
 * An answer: five words, the first its status, or a failure.
 *
 *     OK    RESERVE, CLAIM: id, segment (-1 for a claim), place (the memory's, in grains:
 *           `P_OFFSET`), mark;
 *           RAISE: -; DROP: -
 *           OWN: the prefix's byte count, then its bytes
 *           RELEASE, DROP_UNDER: bodies, bytes (low, high words), waiting; ROOM: -;
 *           EVICT, RESTORE, COOL, PAGE_OUT, PAGE_IN, PAGE_DROP: -
 *     NONE  RESERVE or CLAIM refused (why, negated: `REFUSED_*`), RAISE false, OWN or RELEASE
 *           nothing to give, ROOM none made, EVICT not out, RESTORE no body, COOL refused,
 *           PAGE_OUT not out, PAGE_IN no copy or not read
 *     UNKNOWN, MALFORMED, FAILED  the request refused, or the keeper threw:
 *           the second word the byte count of what is said of it, then its bytes
 *
 * An unknown op or a request that is not of this layout is refused with its
 * failure, never taken for another call.
 */

import { ACCOUNT_UNIT } from './account.js';
import { SERVE_MS, SPIN_MS, mayBlock, nextTurn, serveWhileWaiting } from './bell.js';
import { bufferReaching, reaches } from './bytes.js';
import { ChannelClosed, ChannelNotAnswered, ChannelNotSent, openServer } from './channel.js';
import { FRAME_BYTES, createFrameViews, frameName } from './frame-table.js';
import { LinkClosed, LinkNotAnswered, LinkNotSent } from './link.js';
import { PLACE_GRAIN, PLACE_WORDS, P_ID, P_MARK, P_OFFSET, P_SEGMENT, checkReserve, isFlags,
    placeWord, wordPlace } from './shared.js';
import { readText, readUnits, writeText, writeUnits } from './text.js';

/** The ops. */
export const RESERVE = 1;
export const RAISE = 2;
export const DROP = 3;
export const OWN = 4;
export const RELEASE = 5;
export const ROOM = 6;
export const EVICT = 7;
export const RESTORE = 8;
export const COOL = 9;
export const DROP_UNDER = 10;
export const CLAIM = 11;
export const PAGE_OUT = 12;
export const PAGE_IN = 13;
export const PAGE_DROP = 14;
/** The three of a frame by numbers: its page's place, its number, its generation, its prefix. */
export const FRAME_OUT = 15;
export const FRAME_IN = 16;
export const FRAME_DROP = 17;

/** The answers' statuses. */
const OK = 0;
const NONE = 1;
const UNKNOWN = -1;
const MALFORMED = -2;
const FAILED = -3;
/** What a page put out came to on this side: no answer in its time. */
const LATE = -4;

/**
 * The words before a request's name, and of an answer before its text. A name -
 * a request's, an owner's prefix answered - goes as its UTF-16 units, two bytes
 * each, as the cache's index keeps it: a lone surrogate, which UTF-8 cannot
 * carry, names the same body on both sides. A message goes as UTF-8.
 */
const HEAD_WORDS = 5;
const HEAD = HEAD_WORDS * 4;

const NO_PAGE_FILE = 'remote keeper: no page file is served here';

/** What ends a text cut to the answer's room. */
const CUT = ' [cut]';
const CUT_BYTES = CUT.length;
/** A surrogate with no other half beside it. */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** @typedef {{ words: Int32Array, bytes: Uint8Array }} Lying */

/**
 * A view's memory as words and as bytes, from where it begins: made once a
 * view, as a carrier hands the same view of a slot every time it holds as
 * much. Null where it does not begin on a word.
 *
 * @type {WeakMap<ArrayBufferView, Lying | null>}
 */
const lyings = new WeakMap();
/** @param {Uint8Array | Int32Array} view @returns {Lying | null} */
const lyingOf = view=>{
    let lying = lyings.get(view);
    if (lying === undefined)
    {
        lying = view.byteOffset % 4 !== 0 ? null : {
            words: new Int32Array(view.buffer, view.byteOffset, Math.floor(view.byteLength / 4)),
            bytes: new Uint8Array(view.buffer, view.byteOffset, view.byteLength) };
        lyings.set(view, lying);
    }
    return lying;
};

/**
 * What went from under a prefix: the bodies there were and their bytes, and
 * how many of them are still read, going when their last reader leaves.
 *
 * @typedef {{ bodies: number, bytes: number, waiting: number }} Released
 */

/**
 * What the keeper's thread answers a remote keeper's requests with: the
 * keeper's calls, and the owners of names, where this thread gives them out
 * (none: an owner's request is a failure).
 *
 * @typedef {Object} KeeperServed
 * @property {Pick<import('./keeper.js').Keeper, 'reserve' | 'raise' | 'drop' | 'makeRoom'>
 *     & Partial<Pick<import('./keeper.js').Keeper, 'evict' | 'restore' | 'coolNow' | 'release'
 *     | 'claim'>>}
 *     keeper  `evict` and `restore` where `pages` are shared; `coolNow` where bodies may be
 *     cooled from the other side, `release` where they may be dropped by a prefix, `claim`
 *     where names may be claimed
 * @property {number} [writer]  whose the reservations made here are (`Keeper.newWriter`): the
 *     host says it gone (`Keeper.writerGone`) once the thread on the other side has stopped
 * @property {{ own: (kind: string) => string | null,
 *     release: (prefix: string, held: number) => { bodies: number, bytes: number,
 *     waiting: number } | null }}
 *     [owners]
 * @property {import('./frames.js').PageFile | null} [pageFile]  the run's page file
 *     (`Keeper.openPageFile`), over `pages`; null where the run has none: no frame goes out.
 *     Not given: a request of it is a failure
 * @property {Uint8Array | WebAssembly.Memory} [pages]  the memory both sides share whose
 *     pages are put out and read back (`evict`, `restore`), a request naming a range of it:
 *     a view, or a memory, read as long as it is now; none: such a request is a failure
 */

/**
 * The keeper's thread's side: answers a request of `length` bytes lying in
 * `request` into `answer`, which has room for `room` bytes (`HEAD` at least):
 * the answer's bytes. A request refused, or a call that threw, is answered
 * with its failure, as much of what is said of it as there is room for.
 *
 * @param {KeeperServed} served
 * @returns {(request: Lying, length: number, answer: Lying, room: number) => number}
 */
export function answerKeeper({ keeper, owners, writer = 0, pages, pageFile }){
    /** @type {Lying} */
    let out;
    /** @param {number} status @param {number} [a] @param {number} [b] @param {number} [c] @param {number} [d] */
    const say = (status, a = 0, b = 0, c = 0, d = 0)=>{
        const words = out.words;
        words[0] = status;
        words[1] = a;
        words[2] = b;
        words[3] = c;
        words[4] = d;
        return HEAD;
    };
    let room = 0;
    /**
     * The fixed words and `text` after them; a text past the answer's room cut there,
     * its start kept and said cut (`CUT`): a failure always reaches the asker, its
     * outcome whole, only what is said of it shortened.
     *
     * @param {number} status @param {string} text
     */
    const sayText = (status, text)=>{
        let well = text;
        let length = writeText(out.bytes, HEAD, well, room, true);
        if (length === -1)
        {
            // A lone surrogate, said as UTF-8 says it: no cut for it.
            well = text.replace(LONE, '\uFFFD');
            length = writeText(out.bytes, HEAD, well, room, true);
        }
        if (length < 0)
        {
            length = writeText(out.bytes, HEAD, well, Math.max(HEAD, room - CUT_BYTES));
            length += writeText(out.bytes, HEAD + length, CUT, room);
        }
        say(status, length);
        return HEAD + length;
    };
    /** The fixed words and the name `name` after them, its units. @param {string} name */
    const sayName = name=>{
        const length = writeUnits(out.bytes, HEAD, name, room);
        if (length < 0)
        {
            // Short: said in the room the name did not fit in.
            return sayText(FAILED, 'remote keeper: a name too long to answer');
        }
        say(OK, length);
        return HEAD + length;
    };
    /**
     * What a prefix let go of, or NONE where an owner's was gone already.
     *
     * @param {Released | null} left
     */
    const sayLeft = left=>(left === null ? say(NONE) : say(OK, left.bodies,
        left.bytes % 0x1_0000_0000, Math.floor(left.bytes / 0x1_0000_0000), left.waiting));
    /** Where the keeper answers a reserve. */
    const place = new Int32Array(PLACE_WORDS);
    /**
     * The pages as long as they are now, as far as `end` where they reach it:
     * a memory that grew is viewed again, its length asked anew where this
     * thread still sees it as it was before another grew it (`reaches`).
     *
     * @param {number} end
     */
    let pagesNow = pages instanceof Uint8Array ? pages : null;
    const pagesView = (/** @type {number} */ end)=>{
        if (pages instanceof WebAssembly.Memory && !(pagesNow !== null && pagesNow.length >= end)
            && reaches(pages, end))
        {
            pagesNow = new Uint8Array(bufferReaching(pages, end));
        }
        return pagesNow;
    };
    const frameViews = createFrameViews();
    /** The prefix asked last, and its units: each frame's request names its space's again. */
    let lastPrefix = '';
    /** @param {Uint8Array} bytes @param {number} length */
    const prefixOf = (bytes, length)=>{
        const count = (length - HEAD) / 2;
        let same = count === lastPrefix.length;
        for (let k = 0; same && k < count; k++)
        {
            same = (bytes[HEAD + 2 * k] | bytes[HEAD + 2 * k + 1] << 8)
                === lastPrefix.charCodeAt(k);
        }
        return same ? lastPrefix : (lastPrefix = readUnits(bytes, HEAD, count, true));
    };
    /**
     * A frame's page put out, read back or its copy dropped, by numbers.
     *
     * @param {number} op @param {string} prefix @param {number} a @param {number} frame
     * @param {number} generation
     */
    const answerFrame = (op, prefix, a, frame, generation)=>{
        if (pageFile === undefined)
        {
            return sayText(FAILED, NO_PAGE_FILE);
        }
        if (pageFile === null)
        {
            return say(op === FRAME_DROP ? OK : NONE);
        }
        /** @type {any} the keeper's own takes them by numbers; a host's or a copy of it, by name */
        const file = pageFile;
        const byNumbers = file.byFrame !== undefined && file.evictFrame !== undefined;
        if (op === FRAME_DROP)
        {
            byNumbers ? file.dropFrame(prefix, frame, generation)
                : file.drop(frameName(prefix, frame, generation));
            return say(OK);
        }
        const at = wordPlace(a);
        const shared = pagesView(at + FRAME_BYTES);
        if (!shared)
        {
            return sayText(FAILED, 'remote keeper: no pages are shared here');
        }
        if (at + FRAME_BYTES > shared.length)
        {
            return sayText(MALFORMED,
                `remote keeper: ${FRAME_BYTES} bytes at ${at} are not in the pages shared`);
        }
        const view = frameViews(shared, at);
        if (!byNumbers)
        {
            const name = frameName(prefix, frame, generation);
            return say((op === FRAME_OUT ? file.evict(name, view) : file.restore(name, view))
                ? OK : NONE);
        }
        return say((op === FRAME_OUT ? file.evictFrame(prefix, frame, generation, view)
            : file.restoreFrame(prefix, frame, generation, view)) ? OK : NONE);
    };
    return (request, length, answer, answerRoom)=>{
        out = answer;
        room = answerRoom;
        const words = request.words;
        // A name is whole units: an odd count of its bytes is no name.
        if (length < HEAD || length > request.bytes.length || length !== HEAD + (words[4] >>> 0)
            || (length - HEAD) % 2 !== 0)
        {
            return sayText(MALFORMED,
                `remote keeper: a request of ${length} bytes is not of its layout`);
        }
        const op = words[0];
        const a = words[1];
        const b = words[2];
        const c = words[3];
        if (op < RESERVE || op > FRAME_DROP)
        {
            return sayText(UNKNOWN, `remote keeper: no op ${op}`);
        }
        if ((op === RESERVE || op === EVICT) && !isFlags(c))
        {
            return sayText(MALFORMED, `remote keeper: reservation flags ${c}`);
        }
        try
        {
            if (op >= FRAME_OUT)
            {
                return answerFrame(op, prefixOf(request.bytes, length), a, b, c);
            }
            const name = readUnits(request.bytes, HEAD, (length - HEAD) / 2, true);
            if (op === RESERVE || op === CLAIM)
            {
                if (op === CLAIM && !keeper.claim)
                {
                    return sayText(FAILED, 'remote keeper: no names are claimed from here');
                }
                return (op === RESERVE ? keeper.reserve(name, a >>> 0, c, place, b, writer)
                    : /** @type {NonNullable<typeof keeper.claim>} */ (keeper.claim)(name, a,
                        place, writer))
                    ? say(OK, place[P_ID], place[P_SEGMENT], place[P_OFFSET], place[P_MARK])
                    : say(NONE, place[P_ID], place[P_SEGMENT]);
            }
            if (op === RAISE)
            {
                // Refused for room, why said as a reserve's refusal says it.
                return keeper.raise(name, place) ? say(OK)
                    : say(NONE, place[P_ID], place[P_SEGMENT]);
            }
            if (op === DROP)
            {
                keeper.drop(name);
                return say(OK);
            }
            if (op === DROP_UNDER)
            {
                if (!keeper.release)
                {
                    return sayText(FAILED, 'remote keeper: no bodies are dropped by a prefix'
                        + ' from here');
                }
                return sayLeft(keeper.release(name));
            }
            if (op === COOL)
            {
                if (!keeper.coolNow)
                {
                    return sayText(FAILED, 'remote keeper: no body is cooled from here');
                }
                return say(keeper.coolNow(name) ? OK : NONE);
            }
            if (op === ROOM)
            {
                return say(keeper.makeRoom((a >>> 0) * ACCOUNT_UNIT) ? OK : NONE);
            }
            if (op === PAGE_DROP)
            {
                pageFile?.drop(name);
                return pageFile === undefined ? sayText(FAILED, NO_PAGE_FILE) : say(OK);
            }
            const ofFile = op === PAGE_OUT || op === PAGE_IN;
            if (op === EVICT || op === RESTORE || ofFile)
            {
                if (ofFile && pageFile === undefined)
                {
                    return sayText(FAILED, NO_PAGE_FILE);
                }
                const at = wordPlace(a);
                const bytes = b >>> 0;
                const shared = pagesView(at + bytes);
                if (!shared || !ofFile && (!keeper.evict || !keeper.restore))
                {
                    return sayText(FAILED, 'remote keeper: no pages are shared here');
                }
                if (bytes === 0 || at + bytes > shared.length)
                {
                    return sayText(MALFORMED,
                        `remote keeper: ${bytes} bytes at ${at} are not in the pages shared`);
                }
                const view = shared.subarray(at, at + bytes);
                const done = op === EVICT ? keeper.evict?.(name, view, c)
                    : op === RESTORE ? keeper.restore?.(name, view)
                        : op === PAGE_OUT ? pageFile?.evict(name, view)
                            : pageFile?.restore(name, view);
                return say(done ? OK : NONE);
            }
            if (!owners)
            {
                return sayText(FAILED, 'remote keeper: no owners are given names here');
            }
            if (op === OWN)
            {
                const prefix = owners.own(name);
                return prefix === null ? say(NONE) : sayName(prefix);
            }
            return sayLeft(owners.release(name, a >>> 0));
        }
        catch (e){
            // Its name kept: a cut keeps the start, and the asker knows what failed.
            return sayText(FAILED, e instanceof Error && e.name !== 'Error'
                ? `${e.name}: ${e.message}` : String(/** @type {any} */ (e)?.message ?? e));
        }
    };
}

/** @typedef {ReturnType<typeof answerKeeper>} KeeperAnswer */

/**
 * Serves a remote keeper's channel on this thread's event loop, one wait at a
 * time, until either side closes it: `ended` once it is, every request sent
 * before the close answered. Every blocking wait of this thread answers it too
 * (`serveWhileWaiting`): a worker this thread asks, which needs the keeper to
 * answer, is answered inside that wait. Its answers are written in memory of its own, as
 * long as the channel's slot, which the channel copies into it: an answer is
 * bounded by the slot, as over a link.
 *
 * @param {import('./channel.js').ChannelMemory} memory @param {KeeperAnswer} answer
 * @returns {{ close: () => void, ended: Promise<void> }}
 */
export function serveKeeperChannel(memory, answer){
    const server = openServer(memory);
    const room = server.slotBytes;
    if (room < HEAD)
    {
        server.close();
        throw new RangeError(`remote keeper: a channel's slot of ${room} bytes holds no answer`
            + ` (${HEAD} at least)`);
    }
    const out = /** @type {Lying} */ (lyingOf(new Uint8Array(room)));
    /** The answers' views, by length. @type {Uint8Array[]} */
    const answers = [];
    /** @param {Uint8Array} request */
    const handle = request=>{
        // A request off a word's boundary is refused like any other not of the layout.
        const lying = lyingOf(request) ?? /** @type {Lying} */ (lyingOf(request.slice()));
        const length = answer(lying, request.length, out, room);
        return answers[length] ??= out.bytes.subarray(0, length);
    };
    const servedWhileWaiting = serveWhileWaiting(()=>{
        try
        {
            server.serve(handle, { timeoutMs: 0 });
        }
        catch (e){
            if (!(e instanceof ChannelClosed))
            {
                throw e;
            }
        }
    });
    const ended = (async()=>{
        while (!server.closed())
        {
            try
            {
                // A reader that asked one thing asks the next straight after:
                // looked for briefly, as a link's serving does, where this
                // thread may block; then waited for on the event loop.
                if (await server.serveAsync(handle) > 0 && mayBlock())
                {
                    const until = performance.now() + SERVE_MS;
                    while (server.serve(handle, { timeoutMs: SPIN_MS }) > 0
                        && performance.now() < until)
                    {
                        // Answering.
                    }
                    // A side that asks on and on leaves the loop its turn.
                    performance.now() >= until && await nextTurn();
                }
            }
            catch (e){
                if (!(e instanceof ChannelClosed))
                {
                    throw e;
                }
            }
        }
        // What was asked before the close is still answered.
        if (server.waiting() > 0)
        {
            server.serve(handle);
        }
    })().finally(servedWhileWaiting);
    return { close: server.close, ended };
}

/**
 * The handler of a link's calls in place (`openLink`'s `words`) that answers
 * a remote keeper: its answer written in the slot where the asking side reads it.
 *
 * @param {KeeperAnswer} answer @returns {import('./link.js').WordsHandler}
 */
export const keeperWords = answer=>(request, reply, length)=>{
    const lying = /** @type {Lying} */ (lyingOf(request));
    return answer(lying, length, /** @type {Lying} */ (lyingOf(reply)), reply.byteLength);
};

/**
 * A link's asking side as a remote keeper's carrier: its calls in place, a
 * call that blocks answering the keeper's side's calls meanwhile.
 *
 * @param {import('./link.js').Link} link @returns {Carrier}
 */
export const linkCarrier = link=>({
    ask: (request, { read, timeoutMs })=>link.askBytes(request, read, timeoutMs),
    call: (request, { read })=>link.callBytes(request, read),
});

/**
 * What carries a remote keeper's requests and answers: a channel's client
 * (`openClient`) or a link (`linkCarrier`). `ask` blocks for the answer;
 * `call` does not. Both are done with the request before they return, and
 * keep the calls in the order they were made. `timeoutMs`, where it is given, is an `ask`'s in all:
 * one it passes throws `LinkNotAnswered` or `LinkNotSent`, or a channel's; a host's that knows none
 * waits for the answer.
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * @typedef {{ ask: <T>(request: Uint8Array,
 *     options: { read: (answer: Uint8Array) => T, timeoutMs?: number }) => T,
 *     call: <T>(request: Uint8Array,
 *     options: { read: (answer: Uint8Array) => T }) => Promise<T> }} Carrier
 */

/**
 * The words of an answer, its failure thrown; null where it holds less than its words.
 *
 * @param {Uint8Array} answer
 */
const answered = answer=>{
    const lying = answer.length < HEAD ? null : lyingOf(answer);
    if (lying === null)
    {
        throw new Error(`remote keeper: an answer of ${answer.length} bytes`);
    }
    const words = lying.words;
    if (words[0] < 0)
    {
        throw new Error(readText(answer, HEAD, words[1]));
    }
    return words;
};

/**
 * A reserve's answer into `place`: false where it was refused.
 *
 * @param {Uint8Array} answer @param {Int32Array} place
 */
const placeInto = (answer, place)=>{
    const words = answered(answer);
    // Refused, why said negated in the record's word (`REFUSED_*`), as the keeper says it,
    // and for busy, the holds that keep it so.
    place[P_ID] = words[1];
    place[P_SEGMENT] = words[2];
    if (words[0] === NONE)
    {
        return false;
    }
    place[P_OFFSET] = words[3];
    place[P_MARK] = words[4];
    return true;
};
/** @param {Uint8Array} answer */
const placeLater = answer=>{
    const place = new Int32Array(PLACE_WORDS);
    return placeInto(answer, place) ? place : null;
};
/** @param {Uint8Array} answer */
const readYes = answer=>answered(answer)[0] === OK;
/**
 * A raise's answer read into `place`: true where the body is hot, else why it
 * was refused for room in `P_ID` (negated), 0 where it says nothing.
 *
 * @param {Int32Array | undefined} place
 */
const raiseInto = place=>place === undefined ? readYes : (/** @type {Uint8Array} */ answer)=>{
    const words = answered(answer);
    place[P_ID] = words[0] === OK ? 0 : words[1];
    place[P_SEGMENT] = words[2];
    return words[0] === OK;
};
/** @param {Uint8Array} answer */
const readPrefix = answer=>{
    const words = answered(answer);
    return words[0] === NONE ? null : readUnits(answer, HEAD, words[1] / 2, true);
};
/** @param {Uint8Array} answer */
const readLeft = answer=>{
    const words = answered(answer);
    return words[0] === NONE ? null : { bodies: words[1] >>> 0,
        bytes: (words[2] >>> 0) + (words[3] >>> 0) * 0x1_0000_0000, waiting: words[4] >>> 0 };
};

/** How long a page put out waits for the keeper's thread, and what is counted as long. */
const EVICT_MS = 10_000;
const LONG_MS = 1000;

/** Whether a failure is the carrier closed: the keeper's side gone, or this one. @param {unknown} e */
const closedBy = e=>e instanceof ChannelClosed || e instanceof LinkClosed;

/**
 * The asking side of a remote keeper: the calls a reader on this thread makes
 * of the keeper (`keeper`, for `createReader`), and those an owner of names
 * makes. A call not waited on (`raiseLater`) that fails other than by
 * the carrier closing is handed to `onFailure`, by default thrown where
 * nothing catches them.
 *
 * @param {Carrier} carrier
 * @param {{ onFailure?: (error: unknown) => void }} [options]
 */
export function openKeeperClient(carrier, { onFailure = e=>{
    queueMicrotask(()=>{
        throw e;
    });
} } = {})
{
    let room = 256;
    let request = /** @type {Lying} */ (lyingOf(new Uint8Array(room)));
    /** The requests' views, by length. @type {Uint8Array[]} */
    let views = [];
    /**
     * The request for `op` written into this side's memory: a view of it, valid
     * until the next request is written.
     *
     * @param {number} op @param {string} name @param {number} a @param {number} b @param {number} c
     */
    const write = (op, name, a, b, c)=>{
        if (typeof name !== 'string')
        {
            throw new TypeError(`remote keeper: a name is a string, not`
                + ` ${name === null ? 'null' : typeof name}`);
        }
        if (room < HEAD + name.length * 2)
        {
            room = HEAD + name.length * 2;
            request = /** @type {Lying} */ (lyingOf(new Uint8Array(room)));
            views = [];
        }
        const length = writeUnits(request.bytes, HEAD, name);
        const words = request.words;
        words[0] = op;
        words[1] = a;
        words[2] = b;
        words[3] = c;
        words[4] = length;
        return views[HEAD + length] ??= request.bytes.subarray(0, HEAD + length);
    };
    /**
     * A page's request: its range of the pages shared, in words of 32 bits.
     *
     * @param {number} op @param {string} name @param {number} offset @param {number} length
     * @param {number} flags
     */
    const pageOf = (op, name, offset, length, flags)=>{
        // Each in a word of its own: its place in grains, so a memory64's page past
        // 4 GiB is named; a length up to 4 GiB less one.
        if (!Number.isInteger(offset) || offset < 0 || offset % PLACE_GRAIN !== 0
            || !Number.isInteger(length) || length <= 0 || length > 0xffff_ffff)
        {
            throw new RangeError(`remote keeper: ${length} bytes at ${offset} are no page`);
        }
        return write(op, name, placeWord(offset), length | 0, flags);
    };
    /** @param {string} name @param {number} length @param {number} flags @param {number} owner */
    const reserveOf = (name, length, flags, owner)=>{
        checkReserve(length, flags);
        // The wire carries a length in a word, and no segment holds even half
        // of one: a longer one goes as the longest, refused as too large there
        // as it would be here.
        return write(RESERVE, name, Math.min(length, 0xffff_ffff), owner, flags);
    };
    /**
     * The place a blocking reserve's answer goes to: its asker's, set at each
     * and put back after, as a call a link serves while one waits may reserve
     * too.
     */
    let into = /** @type {Int32Array} */ (new Int32Array(PLACE_WORDS));
    const intoPlace = { read: (/** @type {Uint8Array} */ answer)=>placeInto(answer, into) };
    /**
     * A blocking request whose answer is a place (a reserve's, a claim's), read
     * into `place`: the asker's, set at each and put back after, as a call a link
     * serves while one waits may reserve too.
     *
     * @param {Uint8Array} sent @param {Int32Array} place
     */
    const askPlace = (sent, place)=>{
        const waiting = into;
        into = place;
        try
        {
            return carrier.ask(sent, intoPlace);
        }
        finally
        {
            into = waiting;
        }
    };
    const later = { read: placeLater };
    /** Sent and not waited on. @param {Uint8Array} sent */
    const unwaited = sent=>carrier.call(sent, { read: answered }).catch(e=>{
        if (!closedBy(e))
        {
            onFailure(e);
        }
    });
    /**
     * The names a raise not waited on is out for: a reader that misses a cold
     * body again before it is brought back asks nothing more, where every miss
     * was a call queued behind the last.
     *
     * @type {Set<string>}
     */
    const raising = new Set();
    /** An `evict` not answered in its time is out, and nothing answered since. */
    let late = false;
    const pageCalls = { late: 0, long: 0, longMs: 0, longest: { ms: 0, of: '' } };
    /** @param {string} of @param {number} began */
    const heard = (of, began)=>{
        late = false;
        const ms = performance.now() - began;
        if (ms >= LONG_MS)
        {
            pageCalls.long++;
            pageCalls.longMs += ms;
            pageCalls.longest = ms > pageCalls.longest.ms ? { ms, of } : pageCalls.longest;
        }
    };
    const outIn = { read: readYes, timeoutMs: EVICT_MS };
    const yesIn = { read: readYes };
    const saidIn = { read: answered };
    /**
     * `name`'s page put out by the keeper, in a time: where that thread does not answer the page
     * stays, and so does each asked after, at once, till it answers anything. Safe, as what a
     * late one writes is a copy under a name nobody reads - the page is the memory's still - and
     * the drop behind it takes that away. A read back has no such time: a late one would write
     * into a page that is another's by then.
     *
     * @param {number} op @param {string} name @param {number} offset @param {number} length
     * @param {number} flags
     */
    const putOut = (op, name, offset, length, flags)=>{
        const done = late ? NONE : sentOut(pageOf(op, name, offset, length, flags));
        done === LATE && takenBack(write(op === EVICT ? DROP : PAGE_DROP, name, 0, 0, 0));
        return done === OK;
    };
    /** `putOut` of a frame by numbers. @type {import('./frames.js').PageFileByFrame['evict']} */
    const frameOut = (prefix, frame, generation, offset, length)=>{
        if (length !== FRAME_BYTES)
        {
            return putOut(PAGE_OUT, frameName(prefix, frame, generation), offset, length, 0);
        }
        const done = late ? NONE : sentOut(frameOf(FRAME_OUT, prefix, offset, frame, generation));
        done === LATE && takenBack(write(FRAME_DROP, prefix, 0, frame, generation | 0));
        return done === OK;
    };
    /**
     * @param {number} op @param {string} prefix @param {number} offset @param {number} frame
     * @param {number} generation
     */
    const frameOf = (op, prefix, offset, frame, generation)=>{
        if (!Number.isInteger(offset) || offset < 0 || offset % PLACE_GRAIN !== 0)
        {
            throw new RangeError(`remote keeper: a frame's page at ${offset}`);
        }
        return write(op, prefix, placeWord(offset), frame, generation | 0);
    };
    /** A page's request sent: `OK`, `NONE` where it was refused, `LATE`. @param {Uint8Array} sent */
    const sentOut = sent=>{
        const began = performance.now();
        try
        {
            const done = carrier.ask(sent, outIn);
            heard('evict', began);
            return done ? OK : NONE;
        }
        catch (e){
            if (!(e instanceof LinkNotAnswered || e instanceof LinkNotSent
                || e instanceof ChannelNotAnswered || e instanceof ChannelNotSent))
            {
                throw e;
            }
        }
        return LATE;
    };
    /** The drop behind a page put out too late. @param {Uint8Array} sent */
    const takenBack = sent=>{
        late = true;
        pageCalls.late++;
        carrier.call(sent, saidIn).then(()=>{
            late = false;
        }, e=>{
            closedBy(e) || onFailure(e);
        });
    };
    /** @param {number} op @param {string} name @param {number} offset @param {number} length */
    const readBack = (op, name, offset, length)=>sentIn(pageOf(op, name, offset, length, 0));
    /** @param {Uint8Array} sent */
    const sentIn = sent=>{
        const began = performance.now();
        const done = carrier.ask(sent, yesIn);
        heard('restore', began);
        return done;
    };
    /** @param {Uint8Array} sent */
    const dropped = sent=>{
        const began = performance.now();
        carrier.ask(sent, saidIn);
        heard('drop', began);
    };
    return {
        /** @type {import('./reader.js').KeeperCalls} */
        keeper: {
            // The keeper's thread is the other side's.
            ownThread: false,
            reserve: (name, length, flags, place, owner = 0)=>askPlace(reserveOf(name, length,
                flags, owner), place),
            claim: (name, owner, place)=>askPlace(write(CLAIM, name, owner, 0, 0), place),
            raise: (name, place)=>carrier.ask(write(RAISE, name, 0, 0, 0),
                { read: raiseInto(place) }),
            raiseLater: name=>{
                if (raising.has(name))
                {
                    return;
                }
                raising.add(name);
                unwaited(write(RAISE, name, 0, 0, 0)).finally(()=>raising.delete(name));
            },
            // Waited on: whoever drops a name and asks for it next must find it
            // gone, as it would on the keeper's own thread.
            drop: name=>{
                carrier.ask(write(DROP, name, 0, 0, 0), { read: answered });
            },
            raiseAsync: (name, place)=>carrier.call(write(RAISE, name, 0, 0, 0),
                { read: raiseInto(place) }),
            coolNow: name=>carrier.ask(write(COOL, name, 0, 0, 0), { read: readYes }),
            release: prefix=>/** @type {Released} */ (carrier.ask(write(DROP_UNDER, prefix, 0, 0,
                0), { read: readLeft })),
        },

        /**
         * Puts out the page of `length` bytes at `offset` in the pages both
         * sides share as `name`'s cold body (`Keeper.evict`): true where it is
         * on the disk, and its memory free for something else.
         *
         * @param {string} name @param {number} offset @param {number} length
         * @param {number} [flags]
         */
        evict: (name, offset, length, flags = 0)=>putOut(EVICT, name, offset, length, flags),

        /**
         * Reads `name`'s body into the `length` bytes at `offset` in the pages
         * both sides share (`Keeper.restore`): true where they hold it now.
         *
         * @param {string} name @param {number} offset @param {number} length
         */
        restore: (name, offset, length)=>readBack(RESTORE, name, offset, length),

        /**
         * The run's page file, reached from here (`openFrames({ pageFile })`): the one the
         * keeper's thread serves (`KeeperServed.pageFile`), so a frame put out on one thread is
         * read back on any. The pages are those both sides share.
         *
         * @type {import('./frames.js').PageFile & {
         *     byFrame: import('./frames.js').PageFileByFrame }}
         */
        pageFile: {
            evict: (name, view)=>putOut(PAGE_OUT, name, view.byteOffset, view.length, 0),
            restore: (name, view)=>readBack(PAGE_IN, name, view.byteOffset, view.length),
            drop: name=>dropped(write(PAGE_DROP, name, 0, 0, 0)),
            byFrame: {
                evict: frameOut,
                restore: (prefix, frame, generation, offset, length)=>(length !== FRAME_BYTES
                    ? readBack(PAGE_IN, frameName(prefix, frame, generation), offset, length)
                    : sentIn(frameOf(FRAME_IN, prefix, offset, frame, generation))),
                drop: (prefix, frame, generation)=>dropped(write(FRAME_DROP, prefix, 0, frame,
                    generation | 0)),
            },
        },

        /**
         * The page calls the keeper's thread was slow to answer: the `late` ones put out no page
         * (`evict`'s time ran out), the `long` took a second and more, the longest and what of.
         */
        pageCalls: ()=>({ ...pageCalls, longest: { ...pageCalls.longest } }),

        /**
         * `evict` not waited on, after every call sent before it.
         *
         * @param {string} name @param {number} offset @param {number} length
         * @param {number} [flags] @returns {Promise<boolean>}
         */
        evictLater: (name, offset, length, flags = 0)=>carrier.call(pageOf(EVICT, name, offset,
            length, flags), { read: readYes }),

        /**
         * `restore` not waited on, after every call sent before it.
         *
         * @param {string} name @param {number} offset @param {number} length
         * @returns {Promise<boolean>}
         */
        restoreLater: (name, offset, length)=>carrier.call(pageOf(RESTORE, name, offset, length,
            0), { read: readYes }),

        /**
         * Room asked for without waiting: the place once granted (`P_ID`...),
         * a record of its own, null where the keeper had none.
         *
         * @param {string} name @param {number} length @param {number} flags
         * @returns {Promise<Int32Array | null>}
         */
        reserveLater: (name, length, flags)=>carrier.call(reserveOf(name, length, flags, 0),
            later),

        /**
         * Room in the keeper's account for `bytes` more (`Keeper.makeRoom`):
         * true where it has it now. An account's `room` on this thread.
         *
         * @param {number} bytes @returns {boolean}
         */
        room: bytes=>carrier.ask(write(ROOM, '', Math.min(0xffff_ffff,
            Math.ceil(bytes / ACCOUNT_UNIT)),
        0, 0), { read: readYes }),

        /**
         * Names of the keeper's for one owner of `kind`: their prefix, or null
         * where it gives none.
         *
         * @param {string} kind @returns {string | null}
         */
        own: kind=>carrier.ask(write(OWN, kind, 0, 0, 0), { read: readPrefix }),

        /**
         * The owner of `prefix` goes, saying it held `held` bodies: what the
         * keeper's side found under it, or null where it was gone already.
         *
         * @param {string} prefix @param {number} held
         * @returns {{ bodies: number, bytes: number, waiting: number } | null}
         */
        release: (prefix, held)=>carrier.ask(write(RELEASE, prefix, held, 0, 0),
            { read: readLeft }),

        /**
         * `release` not waited on, after every call sent before it.
         *
         * @param {string} prefix @param {number} held
         * @returns {Promise<{ bodies: number, bytes: number, waiting: number } | null>}
         */
        releaseLater: (prefix, held)=>carrier.call(write(RELEASE, prefix, held, 0, 0),
            { read: readLeft }),
    };
}

/** @typedef {ReturnType<typeof openKeeperClient>} KeeperClient */
