/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls both ways between two threads: each side calls the other and answers
 * the other's calls, through a ring each way and a doorbell a side.
 *
 * A call is made two ways. A side that may block calls and waits (`ask`) - it
 * has nothing to do until the answer comes, and giving its thread back to its
 * event loop is what it is in a worker to avoid. A side that must not stop
 * calls and is handed a promise (`call`). A side waiting for an answer still
 * answers what it is asked meanwhile, at any depth: the other side often
 * cannot answer without asking back, and a waiting side that answered nothing
 * would hold both up for good. So everything sent to a side rings the one
 * doorbell it waits on, and a wait handles the calls that come before its answer.
 *
 * A call is a target, a method and values for arguments (`codec.js`); its
 * answer is a value, or the failure it threw, its message and what it says of
 * itself, thrown again on the side that called. A record is decoded where it
 * lies in the ring. A value longer than a record goes as the ring's parts,
 * one after another, and is decoded once the ring gathered the last. What is large is better not
 * sent at all: a call names where it lies (a body in the cache, a range of a
 * shared buffer).
 *
 * Beside the values, each side has calls in place (`slots` of them out at
 * once): the request's bytes written into the link's shared memory where the
 * other side reads them, an atomic count published after it, the answer the
 * same way back, no record and no value made. It is the path of a protocol
 * that takes turns millions of times - a slice asked for, a trap answered, a
 * keeper's room - for which the value path would be a record, a decode and an
 * object a turn. A word call is such a call of the slot's whole size, its
 * request and answer read as words. Calls in place and value calls are not
 * ordered with each other; each is in order with itself.
 *
 * Both sides may be in one thread: a side that waits for an answer from a side
 * of this thread serves that side in place, which only it can do then.
 *
 * Bytes cross by where they lie. A view of the link's own memory, which both
 * sides map, crosses as its range and is read on the other side where it lies;
 * a view of other shared memory is refused, never copied dead. Private bytes
 * from `lendFrom` up are written once into a stash each way (`lending.js`),
 * read there in place by the handler, and given back as it settles - or kept
 * by it until it gives them back; an answer's are copied out as it comes, as
 * an answer has no handler whose end says when they were read. A value waits
 * for room in the stash as a record waits for room in the ring.
 */

import { SPIN_MS, checkBound, createDoorbell, createTimers, deadlineOf, doorbellBytes, mayBlock,
    serveHere, servedHere } from './bell.js';
import { WrongLayout, bufferReaching, bytesOf, placeIn } from './bytes.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { decodeValue, encodeInto, encodeValue, setOwn, unlend } from './codec.js';
import { isShared, newBuffer } from './memory64.js';
import { Fenced, openEnd } from './identity.js';
import { RingClosed, createRingMemory, openRing, ringBytes } from './ring.js';
import { createQueue } from './queue.js';

/** What a settler is before the first promise. */
function noSettle(){}

/**
 * The settlers of the promise made last, taken by an executor made once: a
 * promise made per call makes no executor of its own. Read, and let go, at
 * once after the `new Promise(takeSettlers)` that set them.
 */
const settlers = { resolve: /** @type {(value: any) => void} */ (noSettle),
    reject: /** @type {(error: any) => void} */ (noSettle) };
/** @param {(value: any) => void} resolve @param {(error: any) => void} reject */
function takeSettlers(resolve, reject){
    settlers.resolve = resolve;
    settlers.reject = reject;
}

/** How a word call's answer is read: in `answer`, by whoever asked. */
const NO_READ = ()=>undefined;

/**
 * The records on a link's rings: a call, an answer, a word call's failure, a
 * name. Each is its kind's byte, two words read where they lie, then one
 * value (`codec.js`): a call's id, its name's number and its arguments; an
 * answer's id, whether it is a value (1) or a failure (0), and that; a word
 * call's number, 0 and its failure; a name's number, 0 and its target and
 * method. A call names its target and method by number, the name sent once
 * before the first call of it.
 */
const CALL = 0;
const ANSWER = 1;
const WORDS_FAILED = 2;
const NAME = 3;
/**
 * A side opened anew: the first record of each opening. The other side forgets
 * the names it was sent and the names it sent, and a record half in, all of
 * which were the opening's before.
 */
const RESET = 4;
/**
 * A call no one answers (`tell`): a call's record with, for an id, the count of a
 * burst's calls (`tellEach`; 0 for one), its name's number and its arguments; no
 * waiting record, no answer.
 */
const TELL = 5;
const RECORD_HEAD = 9;
/** A record that did not read, kept with its error where it is taken. */
const UNREADABLE = -1;
/** The arguments of no call. */
const NO_ARGS = /** @type {any[]} */ ([]);
/** The room a record is first tried in, in place; it grows to the longest one sent. */
const FIRST_GUESS = 256;

/** `value`'s 32 bits at `at` of `bytes`, little-endian. @param {Uint8Array} bytes @param {number} at @param {number} value */
const putWord = (bytes, at, value)=>{
    bytes[at] = value;
    bytes[at + 1] = value >>> 8;
    bytes[at + 2] = value >>> 16;
    bytes[at + 3] = value >>> 24;
};
/** The unsigned 32 bits at `at` of `bytes`. @param {Uint8Array} bytes @param {number} at */
const wordAt = (bytes, at)=>(bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16
    | bytes[at + 3] << 24) >>> 0;
/** A record's head. @param {Uint8Array} bytes @param {number} at @param {number} kind @param {number} first @param {number} second */
const putHead = (bytes, at, kind, first, second)=>{
    bytes[at] = kind;
    putWord(bytes, at + 1, first);
    putWord(bytes, at + 5, second);
};
/**
 * The words of a link's calls in place: its layout, the words of a slot's
 * request, its slots; who holds each side and whether it is inside a call, two
 * words a side (`openEnd`), and the openings made,
 * each the epoch its names and ids are of.
 */
const LAYOUT = 0;
const WORDS = 1;
const SLOTS = 2;
const OWNERS_AT = 3;
const OPENINGS = 7;
const HEAD_WORDS = 8;
/** A word that no zeroed or foreign memory holds: "LNK" and the layout's version. */
const LINK_LAYOUT = 0x4c4e4b06;
/**
 * A side's calls in place: the calls it made and those the other side
 * answered, counts that wrap at 2^32, the records it took off the ring it
 * reads, kept across its openings, and whether it ever called a method in place
 * (the other side looks at its slots only then, or with a handler of words); then
 * its slots, call `n` in slot `n`
 * modulo their count. A slot: whether its answer is a failure (then sent as
 * a value before the answer's count), the bytes of the request and of the
 * answer, the method it calls (its name's number and 1, 0 for a call of words),
 * and the records its side sent before it, which the other side handles first;
 * then the request's words and the answer's.
 */
const ASKED = 0;
const ANSWERED = 1;
const TAKEN = 2;
const CALLS_METHODS = 3;
const CALLS_HEAD = 4;
const FAILED = 0;
const REQUEST_BYTES = 1;
const ANSWER_BYTES = 2;
const METHOD = 3;
const MARK = 4;
const SLOT_HEAD = 5;
/** The id a call in place of a method is answered by: the call taken, in its slot. */
const IN_PLACE = -2;
/** What a call that could not go in place answers: it goes as a record. */
const NOT_IN_PLACE = Symbol('not in place');
/**
 * Who takes a slot's answer: nobody (free), a wait, a promise, the word call;
 * or whoever reads it now, which a call made inside that read cannot wait
 * for.
 */
const FREE = 0;
const WAITED = 1;
const LATER = 2;
const WORD_CALL = 3;
const READING = 4;

/**
 * A method of a fixed schema (`openLink`'s `methods`): its arguments and its answer each
 * of one type named once, so a call carries their bytes in the record as they are - no
 * value's tags, no tree made or walked - and its answer the same back. The types: 32-bit
 * integers signed and not, a 64-bit float, and for an answer `void` (undefined).
 */
const I32 = 0;
const U32 = 1;
const F64 = 2;
const VOID = 3;
const TYPE_CODES = new Map([['i32', I32], ['u32', U32], ['f64', F64], ['void', VOID]]);
const TYPE_BYTES = [4, 4, 8, 0];
/**
 * The values a method's record carries, as their types say: its arguments (a list of
 * `codes.length`), or its answer (`single`, one value, none for `void`), `bytes` long.
 *
 * @typedef {{ codes: number[], bytes: number, single: boolean }} FixedPart
 * @typedef {{ args: FixedPart, answer: FixedPart, signature: string }} FixedSchema
 */
/** The schemas met, by signature: made once each. @type {Map<string, FixedSchema>} */
const schemas = new Map();
/**
 * The schema a signature names (`i32,f64>void`, its arguments' types, then its answer's),
 * as a method declared it or as its name crossed; one that names no schema is refused.
 *
 * @param {string} signature
 * @returns {FixedSchema}
 */
const schemaOf = signature=>{
    const known = schemas.get(signature);
    if (known !== undefined)
    {
        return known;
    }
    const [args, answer, more] = String(signature).split('>');
    /** @param {string} type */
    const code = type=>{
        const found = TYPE_CODES.get(type);
        if (found === undefined)
        {
            throw new TypeError(`link: a method's schema names ${type}, no type of a fixed schema`
                + ' (i32, u32, f64, and void for an answer)');
        }
        return found;
    };
    const codes = args === '' ? [] : args.split(',').map(code);
    const answerCode = code(answer);
    if (more !== undefined || codes.includes(VOID) || codes.length > 64)
    {
        throw new TypeError(`link: a method's schema ${signature}`);
    }
    const schema = { signature, args: { codes, bytes: codes.reduce((sum, c)=>sum + TYPE_BYTES[c],
        0), single: false }, answer: { codes: answerCode === VOID ? [] : [answerCode],
        bytes: TYPE_BYTES[answerCode], single: true } };
    schemas.set(signature, schema);
    return schema;
};
/**
 * Whether `value` is one of type `code` exactly, so it comes back the same: an integer of
 * the type's range (not -0), any number for a float, undefined for none.
 *
 * @param {number} code @param {unknown} value
 */
const isOf = (code, value)=>(code === F64 ? typeof value === 'number'
    : code === I32 ? Object.is(/** @type {number} */ (value) | 0, value)
        : Object.is(/** @type {number} */ (value) >>> 0, value));
/**
 * Whether `list` is a list of `part`'s arguments, each of its type: a loop, no closure
 * made a call.
 *
 * @param {FixedPart} part @param {unknown} list
 */
const isList = (part, list)=>{
    const codes = part.codes;
    if (!Array.isArray(list) || list.length !== codes.length)
    {
        return false;
    }
    for (let k = 0; k < codes.length; k++)
    {
        if (!isOf(codes[k], list[k]))
        {
            return false;
        }
    }
    return true;
};
/** @param {FixedPart} part */
const typesOf = part=>part.codes.map(code=>[...TYPE_CODES.keys()][code]).join(', ');
/**
 * `value` - a part's arguments, or its one answer - written at `at` of `view` as its
 * types say; with `count`, `value` is a list of `count` argument lists written one after
 * another, as a burst of calls told carries them. A value of another type, or a list of
 * another length, is a `TypeError`, nothing of it said written.
 *
 * @param {FixedPart} part @param {any} value @param {DataView} view @param {number} at
 * @param {number} [count]  argument lists in `value`; 0 for one
 */
const putFixed = (part, value, view, at, count = 0)=>{
    const codes = part.codes;
    if (part.single)
    {
        if (codes.length === 0 ? value !== undefined : !isOf(codes[0], value))
        {
            throw new TypeError(`link: an answer of ${typeof value} where the method's schema`
                + ` says ${codes.length === 0 ? 'void' : typesOf(part)}`);
        }
    }
    const lists = count === 0 ? 1 : count;
    for (let n = 0; n < lists && !part.single; n++)
    {
        if (!isList(part, count === 0 ? value : value[n]))
        {
            throw new TypeError(`link: arguments that are not the method's schema's (${
                typesOf(part)})`);
        }
    }
    for (let n = 0; n < lists; n++)
    {
        const list = count === 0 ? value : value[n];
        for (let k = 0; k < codes.length; k++)
        {
            const one = part.single ? list : list[k];
            if (codes[k] === F64)
            {
                view.setFloat64(at, one, true);
                at += 8;
            }
            else
            {
                view.setInt32(at, one, true);
                at += 4;
            }
        }
    }
};
/**
 * A part's values read at `at` of `view`, `length` bytes: its arguments, a list, or its
 * one answer; with `count`, `count` argument lists one after another, a list of them. A
 * length the schema does not say is refused.
 *
 * @param {FixedPart} part @param {DataView} view @param {number} at @param {number} length
 * @param {number} [count]  argument lists to read; 0 for one
 */
const readFixed = (part, view, at, length, count = 0)=>{
    const lists = count === 0 ? 1 : count;
    if (length !== part.bytes * lists)
    {
        throw new Error(`link: a call of a fixed schema of ${length} bytes, not its`
            + ` ${part.bytes * lists}`);
    }
    const codes = part.codes;
    if (part.single)
    {
        return codes.length === 0 ? undefined : codes[0] === F64 ? view.getFloat64(at, true)
            : codes[0] === I32 ? view.getInt32(at, true) : view.getUint32(at, true);
    }
    const all = count === 0 ? null : new Array(count);
    let values = null;
    for (let n = 0; n < lists; n++)
    {
        values = new Array(codes.length);
        for (let k = 0; k < codes.length; k++)
        {
            const code = codes[k];
            if (code === F64)
            {
                values[k] = view.getFloat64(at, true);
                at += 8;
            }
            else
            {
                values[k] = code === I32 ? view.getInt32(at, true) : view.getUint32(at, true);
                at += 4;
            }
        }
        if (all !== null)
        {
            all[n] = values;
        }
    }
    return all ?? values;
};

/**
 * A side's methods of a fixed schema, by target and method, checked: what `openLink`'s
 * `methods` declares, each `{ args: [type, ...], answer: type }`.
 *
 * @param {Methods | undefined} methods
 * @returns {Map<string, Map<string, FixedSchema>>}
 */
const declaredOf = methods=>{
    const declared = new Map();
    for (const [target, ofTarget] of Object.entries(methods ?? {}))
    {
        const byMethod = new Map();
        for (const [method, { args, answer }] of Object.entries(ofTarget))
        {
            if (!Array.isArray(args) || typeof answer !== 'string')
            {
                throw new TypeError(`link: ${callName(target, method)}'s schema: args, a list of`
                    + ' types, and answer, a type');
            }
            byMethod.set(method, schemaOf(`${args.join(',')}>${answer}`));
        }
        declared.set(target, byMethod);
    }
    return declared;
};
/**
 * What makes a DataView of the bytes it is handed, again only for other bytes: one a
 * side, which sees its ring's bytes nearly always.
 */
const viewer = ()=>{
    /** @type {Uint8Array | null} */
    let seen = null;
    let view = /** @type {DataView} */ (new DataView(new ArrayBuffer(0)));
    return (/** @type {Uint8Array} */ bytes)=>{
        if (seen !== bytes)
        {
            seen = bytes;
            view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
        return view;
    };
};

/** How long a writer waits for room before it looks at what came in again. */
const ROOM_LOOK_MS = 1;
/** Thrown inside a send whose time ran out before its record began to go: caught by the call. */
const NOT_SENT = Symbol('not sent');
/** A value of a call or an answer that did not decode: the call fails with `error`. */
class Unread {
    /** @param {unknown} error */
    constructor(error){
        this.error = error;
    }
}
/** What `idleAsync` answers where it made no wait. */
const HANDLED = Promise.resolve(/** @type {'handled'} */ ('handled'));
/** What `idleAsync` answers on a side closed. */
const ENDED_CLOSED = Promise.resolve(/** @type {WaitEnd} */ ('closed'));
/** A lend handed a handler: held while it runs, or kept by it (`keep`) until it gives it back. */
const READ = 0;
const KEPT = 1;
/**
 * Why a call ended before any of it went, so the other side never runs it:
 * its time ran out waiting for room, or the side was holding as much as it
 * admits already (`unsentLimit`, `waitingLimit`). Apart from `LinkClosed`
 * and from a failure the other side answered: this call was not made at all.
 */
export class LinkNotSent extends Error {
    /** @param {string} what  the call @param {string} why */
    constructor(what, why){
        super(`link: ${what} not sent: ${why}`);
        this.name = 'LinkNotSent';
    }
}
/** @param {string} what @param {number} ms */
const notSent = (what, ms)=>new LinkNotSent(what, `no room to send it in ${ms} ms`);
/**
 * Why a call that went was not run: it names a name the opening that took it was never
 * sent - its side was opened anew after the caller named it, and the caller had not read
 * that opening's reset, which makes it send its names again. Its caller may make it again.
 */
const NOT_RUN = 'the other side opened anew before the call was taken; it was not run';
/** An answer's word of a call not run (`NOT_RUN`): no value, the caller says why. */
const NOT_RUN_ANSWER = 3;
/** A slot's failed word of a call in place not run: no failure is sent before it. */
const NOT_RUN_IN_PLACE = 2;
/** What `answerWords` is handed for a call in place not run. */
const NOT_RUN_FAILURE = Symbol('not run');

/**
 * Why a call that went was not answered by its time: the other side may run
 * it still, and its answer, if one comes, is read by nobody. Apart from
 * `LinkNotSent`, a call never sent, and `LinkClosed`.
 */
export class LinkNotAnswered extends Error {
    /** @param {string} what  the call @param {number} timeoutMs */
    constructor(what, timeoutMs){
        super(`link: ${what} not answered in ${timeoutMs} ms`);
        this.name = 'LinkNotAnswered';
    }
}

/**
 * What a side holds at most before it refuses a new call: bytes of records
 * waiting for room, as many rings as this of its own, and calls waiting for
 * their answers. Measured on a game's run (Doom 3, four executors, 240 s), a
 * side held none at its most; the bounds stop a reader that stopped reading,
 * not a burst. Answers and the link's own records are never refused: a side
 * must always be able to answer what it was asked.
 */
const UNSENT_RINGS = 16;
const WAITING_LIMIT = 4096;

/** A link's rings, each way, by default: what a call and its values fit in, many times over. */
const LINK_BYTES = 1 << 20;
/** A link's stash, each way, by default: bytes lent at once and not yet read. */
const STASH_BYTES = 1 << 18;
/**
 * Private bytes from this many up are lent through the stash, smaller ones copied
 * through the ring, by default (`openLink`'s `lendFrom`): a call of 1 KiB of bytes and
 * its answer, in one thread, took 2.9 to 3.5 us lent against 4.7 to 5.4 copied, 256
 * bytes about 3.0 either way (Node 24, medians of 5, three runs each).
 */
const LEND_FROM = 1024;
/**
 * The bytes of a stash a slot of its lending stands for: as many lends out at once as
 * the stash holds of these. The link's layout, apart from the threshold a side lends from.
 */
const STASH_SLOT_BYTES = 1024;
/** A stash's slots. @param {number} stash */
const stashSlots = stash=>Math.max(1, stash / STASH_SLOT_BYTES);

/** Why a call ended without its answer: the link is closed, or closing, and nothing will answer it. */
export class LinkClosed extends Error {
    /** @param {string} what  the call */
    constructor(what){
        super(`link: ${what}: the link is closed`);
        this.name = 'LinkClosed';
    }
}

/**
 * A failure as it crosses (`codec.js`'s error): the error itself, its kind,
 * message, cause and what it says of itself - a code the caller tells failures
 * apart by, what a read was missing - so the side that called throws what the
 * other side threw; where some of that cannot cross, an `Error` of its message
 * and the rest. A throw of no error is an `Error` of its text.
 *
 * @param {unknown} e
 */
const failureOf = e=>{
    if (!(e instanceof Error))
    {
        return new Error(String(e));
    }
    try
    {
        encodeValue(e);
        return e;
    }
    catch {
        // What cannot cross is left behind: the message still does.
    }
    const told = new Error(e.message);
    for (const [name, value] of Object.entries(e))
    {
        try
        {
            encodeValue(value);
            setOwn(/** @type {any} */ (told), name, value);
        }
        catch {
            // Left behind, as above.
        }
    }
    return told;
};

/** What a value call is called in an error. @param {string} target @param {string} method */
const callName = (target, method)=>`${target}.${method}`;
/**
 * What a wait says it waited for: `what`, or with `method` the value call
 * `what.method`, its name made only here.
 *
 * @param {string} what @param {string | undefined} method
 */
const saidOf = (what, method)=>(method === undefined ? what : callName(what, method));


/**
 * One side of a link's memory: the ring it writes, the ring it reads (its
 * doorbell this side's), and the words of both sides' word calls, with which
 * of their two calls is this side's; the memory the link lies in, and the
 * stash it lends bytes through and the one it reads them from.
 *
 * @typedef {Object} LinkEnd
 * @property {import('./ring.js').RingMemory} out
 * @property {import('./ring.js').RingMemory} in
 * @property {Int32Array} words  the words of calls in place, in the link's range
 * @property {0 | 1} side
 * @property {WebAssembly.Memory | SharedArrayBuffer} memory
 * @property {import('./lending.js').LendingMemory} lendOut
 * @property {import('./lending.js').LendingMemory} lendIn
 */

/**
 * @typedef {{ capacity?: number, words?: number, slots?: number, stash?: number,
 *     bellA?: import('./bell.js').DoorbellMemory, bellB?: import('./bell.js').DoorbellMemory,
 *     memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }} LinkOptions
 *     capacity: each ring's bytes (`LINK_BYTES`); words: of a call in place's request, and of
 *     its answer (4); slots: such calls a side has out at once, a power of two (1); stash:
 *     each way's stash of bytes lent, a power of two from 4 KiB (`STASH_BYTES`); memory
 *     and at: where it is placed
 */

/** @param {number} words @param {number} slots */
const checkCalls = (words, slots)=>{
    if (!Number.isInteger(words) || words < 0 || words > 256)
    {
        throw new RangeError(`link: calls in place of ${words} words`);
    }
    if (!Number.isInteger(slots) || slots < 1 || slots > 256 || (slots & (slots - 1)) !== 0)
    {
        throw new RangeError(`link: ${slots} slots of calls in place`);
    }
    return (HEAD_WORDS + 2 * sideWords(words, slots)) * 4;
};

/** A stash's bytes, checked: a power of two the lending takes, holding a lend at least. @param {number} stash */
const checkStash = stash=>{
    if (!(stash >= STASH_SLOT_BYTES))
    {
        throw new RangeError(`link: a stash of ${stash} bytes, under ${STASH_SLOT_BYTES}`);
    }
    return lendingBytes({ slots: stashSlots(stash), stash });
};

/**
 * The bytes a link takes where it is placed (`createLinkMemory`'s `memory` and
 * `at`): its two rings, its two bells, its words of calls in place and its two stashes.
 *
 * @param {LinkOptions} [options]
 */
export const linkBytes = ({ capacity = LINK_BYTES, words = 4, slots = 1,
    stash = STASH_BYTES } = {})=>2 * ringBytes({ capacity }) + 2 * doorbellBytes()
    + Math.ceil(checkCalls(words, slots) / 64) * 64 + 2 * checkStash(stash);

/**
 * The memory of a new link, as each of its two sides opens it: at byte `at` of
 * `memory` (a range of one shared memory, `linkBytes` long, as every primitive
 * is placed - its rings, its bells, its words and its stashes one after
 * another), or of a buffer of its own, laid out the same: the memory a view
 * names by range. A side's doorbell is what it waits on; one handed in may be
 * shared with whatever else the same thread waits for, so one wait serves them all.
 *
 * @param {LinkOptions} [options]
 * @returns {{ a: LinkEnd, b: LinkEnd }}
 */
export function createLinkMemory(options = {}){
    const { capacity = LINK_BYTES, words = 4, slots = 1, stash = STASH_BYTES, bellA,
        bellB } = options;
    const wordBytes = checkCalls(words, slots);
    const memory = options.memory ?? newBuffer(linkBytes(options));
    const at = options.memory === undefined ? 0 : options.at ?? 0;
    // Each part at its own place in the range, one after another.
    const ring = ringBytes({ capacity });
    /** @param {number} offset */
    const there = offset=>({ memory, at: at + offset });
    // Each side waits on one word, its bell: the other side's records ring
    // it, and so does room the other side frees in the ring this side writes.
    const forA = bellA ?? createDoorbell(there(2 * ring));
    const forB = bellB ?? createDoorbell(there(2 * ring + doorbellBytes()));
    const toA = createRingMemory({ capacity, bell: forA, roomBell: forB, ...there(0) });
    const toB = createRingMemory({ capacity, bell: forB, roomBell: forA, ...there(ring) });
    const blockAt = 2 * ring + 2 * doorbellBytes();
    const blockBytes = Math.ceil(wordBytes / 64) * 64;
    const block = placeIn('link', there(blockAt), blockBytes);
    const shared = new Int32Array(block.buffer, block.at, wordBytes / 4);
    const head = shared;
    head[LAYOUT] = LINK_LAYOUT;
    head[WORDS] = words;
    head[SLOTS] = slots;
    const lent = checkStash(stash);
    /** @param {number} k */
    const stashOf = k=>createLendingMemory({ memory, at: at + blockAt + blockBytes + k * lent,
        slots: stashSlots(stash), stash });
    const lendToA = stashOf(0);
    const lendToB = stashOf(1);
    return { a: { out: toB, in: toA, words: shared, side: 0, memory, lendOut: lendToB,
        lendIn: lendToA },
    b: { out: toA, in: toB, words: shared, side: 1, memory, lendOut: lendToA,
        lendIn: lendToB } };
}

/** A side's words of calls in place. @param {number} size @param {number} slots */
const sideWords = (size, slots)=>CALLS_HEAD + slots * (SLOT_HEAD + 2 * size);

/**
 * A side's methods of a fixed schema, by target and method: the types of a call's
 * arguments and of its answer (`FixedSchema`). Declared by the side that calls; the
 * schema crosses with the method's name, once.
 *
 * @typedef {Record<string, Record<string, { args: readonly ('i32' | 'u32' | 'f64')[],
 *     answer: 'i32' | 'u32' | 'f64' | 'void' }>>} Methods
 */

/**
 * What a side answers the other's value calls with: a handler per target and
 * method, which may return a promise, its answer sent when it settles.
 *
 * @typedef {Record<string, Record<string, (...args: any[]) => any>>} Handlers
 */

/**
 * What answers the other side's calls in place in `pump`, so at any depth of
 * a wait: the request's words and the answer's, both where they lie, and the
 * bytes of the request; it writes the answer before it returns, and returns
 * its bytes (the slot's whole size where it returns nothing, as a word call's
 * answer is). A throw is the call's failure. A side whose answer cannot be
 * made in one turn (a slice run between turns of its event loop) has none,
 * and takes the call itself (`takeWords`, `answerWords`).
 *
 * @typedef {(request: Int32Array, answer: Int32Array,
 *     length: number) => number | void} WordsHandler
 */

/**
 * One side of a link.
 *
 * @param {LinkEnd} end
 * @param {Handlers} [handlers]
 * @param {{ words?: WordsHandler, spinMs?: number | (() => number), afterSend?: () => void,
 *     onAfterSendFailure?: (error: unknown) => void, unsentLimit?: number,
 *     waitingLimit?: number, identity?: import('./identity.js').Identity,
 *     onTellFailure?: (error: unknown, target: string, method: string) => void,
 *     methods?: Methods, lendFrom?: number }}
 *     [options]  identity: the opening thread's; a side is open once at a time, and one held
 *     by an identity said gone is taken over by the next opening (`openEnd`); with none, the
 *     side is held by this opening until the link ends. spinMs: how long a blocking wait
 *     looks before it sleeps, or what says so as each wait begins; by default as long as
 *     this side's waits learnt to (`createSpin`).
 *     afterSend: run after each send has rung the other side, where the other side must also
 *     be told another way (a word its running loop polls). The send is made by then: a
 *     throw from it fails no call, and is counted (`afterSendFailures`) and handed to
 *     onAfterSendFailure in a microtask, by default thrown there, where nothing catches it:
 *     neither runs inside a send, so neither can leave a record or a slot half made.
 *     unsentLimit, waitingLimit: the bytes of records waiting for room, and the calls
 *     waiting for answers, at which this side refuses a new call (one call is always
 *     admitted, however long),
 *     `LinkNotSent` (16 of its outbound ring, and 4096); answers are never refused.
 *     onTellFailure: what is handed a handler's failure of a call told (`tell`), which has
 *     nobody to answer; with none, it is thrown by the side's next pump, as an answer's
 *     that could not be sent is.
 *     methods: this side's calls of a fixed schema (`Methods`): their arguments and answers
 *     cross as the bytes their types say, checked against them as the call is made.
 *     lendFrom: the bytes from which this side lends private bytes through the stash rather
 *     than copy them through its ring (`LEND_FROM`); a whole number from 1, or Infinity to
 *     copy them all.
 */
export function openLink(end, handlers = {}, { words: wordsHandler, spinMs, afterSend,
    onAfterSendFailure = e=>{
        throw e;
    }, unsentLimit = UNSENT_RINGS * end.out.data.byteLength,
    waitingLimit = WAITING_LIMIT, identity, onTellFailure, methods, lendFrom = LEND_FROM } = {})
{
    if (!(lendFrom === Infinity || (Number.isInteger(lendFrom) && lendFrom >= 1)))
    {
        throw new RangeError(`link: lendFrom of ${lendFrom}: a whole number from 1, or Infinity`);
    }
    checkBound('link', 'unsentLimit', unsentLimit);
    const declared = declaredOf(methods);
    checkBound('link', 'waitingLimit', waitingLimit);
    // The link's own words first: memory of no link is refused as no link, not as
    // the first of its rings.
    const words = end.words;
    const size = words[WORDS];
    const slots = words[SLOTS];
    if (words.length < HEAD_WORDS || words[LAYOUT] !== LINK_LAYOUT || !(size >= 0) || !(slots >= 1)
        || (slots & (slots - 1)) !== 0 || words.length < HEAD_WORDS + 2 * sideWords(size, slots)
        || (end.side !== 0 && end.side !== 1))
    {
        throw new WrongLayout('link');
    }
    const outbound = openRing(end.out);
    const inbound = openRing(end.in);
    const bell = inbound.bell;
    if (inbound.closed())
    {
        throw new LinkClosed('opening a side');
    }
    // One opening a side at a time: what it was sent and what it sends is its own.
    const guard = openEnd(words, OWNERS_AT + 2 * end.side, OPENINGS, identity,
        `link: side ${end.side === 0 ? 'a' : 'b'}`);
    // The stashes, each side's end held as the link's: this side lends through the
    // one it writes and reads the other's.
    /** @type {ReturnType<typeof openLender>} */
    let lender;
    /** @type {ReturnType<typeof openBorrower>} */
    let borrower;
    try
    {
        lender = openLender(end.lendOut, {}, { identity });
        try
        {
            borrower = openBorrower(end.lendIn, {}, { identity });
        }
        catch (e){
            lender.close();
            throw e;
        }
    }
    catch (e){
        guard.release();
        throw e;
    }
    const opening = Atomics.add(words, OPENINGS, 1) + 1;
    const stride = sideWords(size, slots);
    const mine = HEAD_WORDS + end.side * stride;
    const theirs = HEAD_WORDS + (1 - end.side) * stride;
    /** Waits look this long, or as the side's waits learnt to (undefined). */
    const look = typeof spinMs === 'function' ? spinMs : ()=>spinMs;
    /** The views records of a fixed schema are written and read through. */
    const writeView = viewer();
    const readView = viewer();
    /**
     * The schema `target.method` was declared with, or null: a value call.
     *
     * @param {string} target @param {string} method
     */
    const fixedOf = (target, method)=>declared.get(target)?.get(method) ?? null;
    /**
     * The type of the answer a call waiting takes as its schema says, or null where nobody
     * waits for it (a late answer).
     *
     * @param {{ target: string, method: string } | undefined} call
     */
    const answerOf = call=>(call === undefined ? null
        : /** @type {FixedSchema} */ (fixedOf(call.target, call.method)).answer);
    /**
     * Its records and word sends, the word sends that woke the other side, its waits that
     * slept; values lent through the stash and their bytes.
     */
    const counts = { sent: 0, woke: 0, slept: 0, afterSendFailures: 0, unsentBytesPeak: 0,
        waitingPeak: 0, refused: 0, lent: 0, lentBytes: 0, tellFailures: 0, inPlace: 0,
        staleTells: 0 };
    /** The last failure of a handler of a call told (`tell`), null for none. @type {unknown} */
    let lastTellFailure = null;
    /** `afterSend`, after a send made: what it throws is its own failure, not the call's. */
    const told = ()=>{
        try
        {
            afterSend?.();
        }
        catch (e){
            counts.afterSendFailures++;
            // Not inside the send: what the handler does, a throw included, is its own.
            queueMicrotask(()=>onAfterSendFailure(e));
        }
    };
    /** A word send, and whether it woke the other side. @param {boolean} notified */
    const sent = notified=>{
        counts.sent++;
        if (notified)
        {
            counts.woke++;
        }
        told();
    };

    /** The link's memory, as its views are made: a `SharedArrayBuffer` as a memory of it. */
    const memory = isShared(end.memory) ? { buffer: end.memory }
        : /** @type {WebAssembly.Memory} */ (end.memory);
    /** Where the stashes lie in it, both: a view there is bytes lent, not a range named. */
    const stashFrom = Math.min(end.lendOut.at, end.lendIn.at);
    const stashTo = stashFrom + 2 * lendingBytes(end.lendOut);
    /**
     * The bytes the encode under way lends: where each one's lend goes in what it writes,
     * and the bytes - a copy where its record is made apart, to wait. None is lent as the
     * encode meets it: a record's are lent all together as it goes (`lendAll`).
     *
     * @type {any[]}
     */
    const pendingNow = [];
    /** Whether the encode under way writes into the ring's room, to go at once: no copy. */
    let inRing = false;
    /**
     * The views of the stash this side handed its handlers, by view: each one's
     * lend; and those lends held, `READ` while their handler runs or `KEPT`.
     *
     * @type {WeakMap<ArrayBufferView, number>}
     */
    const lendsOf = new WeakMap();
    /** @type {Map<number, number>} */
    const held = new Map();
    /** The lends the record being decoded began, given back as its handler settles. @type {number[] | null} */
    let takenLends = null;
    /** Whether the record being decoded has no handler (an answer): its bytes lent are copied out. */
    let copying = false;
    /** What the codec writes and reads this side's values through (`CodecPlace`). */
    const place = {
        memory,
        lendFrom,
        lendTo: end.lendOut.stash,
        copied: 0,
        /** @param {ArrayBufferView} view */
        ranged: view=>{
            if (view.buffer !== memory.buffer && view.buffer !== bufferReaching(memory,
                view.byteOffset + view.byteLength))
            {
                throw new Error('link: a view of shared memory the link cannot name: only one of'
                    + ' the memory both sides share crosses, as its range, never as a copy');
            }
            return view.byteOffset + view.byteLength <= stashFrom || view.byteOffset >= stashTo;
        },
        /** @param {Uint8Array} bytes @param {number} at */
        lend: (bytes, at)=>{
            // A buffer (`buffer`) goes as it is; a room lent already throws here, nothing sent.
            const room = lender.holdsRoom(bytes);
            // Copied by Uint8Array's own slice: a Buffer's own makes a view of the same
            // bytes, which its owner may write again before the record goes.
            pendingNow.push(at, inRing || room ? bytes : Uint8Array.prototype.slice.call(bytes));
            return -1;
        },
        /**
         * @param {number} lend @param {number} length
         * @param {import('./codec.js').ViewKind} Kind @param {number} unit
         */
        take: (lend, length, Kind, unit)=>{
            const at = borrower.begin(lend);
            if (at < 0)
            {
                throw new Error(`link: ${length} bytes lent, gone before they were read`);
            }
            const buffer = bufferReaching(memory, at + length);
            if (copying)
            {
                const copy = new Uint8Array(buffer, at, length).slice();
                giveBackLend(lend);
                return Kind === Uint8Array ? copy : new Kind(copy.buffer, 0, length / unit);
            }
            // A room starts on a grain: a view of any kind lies aligned in it.
            const view = new Kind(buffer, at, length / unit);
            (takenLends ??= []).push(lend);
            held.set(lend, READ);
            lendsOf.set(view, lend);
            return view;
        },
    };
    /** Lend `lend` read: done, and the other side rung, as a send of its may wait for the room. @param {number} lend */
    const giveBackLend = lend=>{
        // Let go of the link: the borrower's close made every lend it held done.
        if (state.let)
        {
            return;
        }
        held.delete(lend);
        borrower.done(lend);
        outbound.bell.ring();
    };
    /** The lends a handler was handed given back as it settled, but those it kept. @param {number[] | null} lends */
    const release = lends=>{
        if (lends === null || state.let)
        {
            return;
        }
        for (const lend of lends)
        {
            if (held.get(lend) === READ)
            {
                giveBackLend(lend);
            }
        }
    };
    /** Lends a record given up before it went took: back to the stash. @param {number[] | null} lends */
    const withdrawLends = lends=>{
        const count = lends === null ? 0 : lends.length;
        for (let k = 0; k < count; k++)
        {
            try
            {
                lender.withdraw(/** @type {number[]} */ (lends)[k]);
            }
            catch (e){
                // A thread said gone: its repair gave the stash back.
                if (!(e instanceof Fenced))
                {
                    throw e;
                }
            }
        }
    };

    /**
     * This opening's ids: its epoch in the high bits, so an answer the other
     * side wrote for an opening before, read by this one, finds no call of its.
     */
    const idBase = ((opening & 0xfff) << 20) >>> 0;
    let nextId = 1;
    /**
     * The calls not answered yet, by id, whether a promise or a wait is
     * handed their answer: each answer settles its own, in whatever order
     * the answers come.
     *
     * @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void,
     *     target: string, method: string }>}
     */
    const waiting = new Map();
    /**
     * The ids of calls that went and whose caller stopped waiting - its time ran out, a
     * wait that threw - while their answer may still come: each held until it does, or
     * until the other side is opened anew, whose openings answer no call of the one
     * before. An id taken again while either holds it would hand that answer to
     * another call.
     *
     * @type {Set<number>}
     */
    const late = new Set();
    /**
     * The next id free: an opening's 20 bits of a word on the wire, starting again past
     * them, never one a call waiting or a late answer holds. A side holding every id is
     * refused the call, as one holding as many calls as it admits.
     *
     * @param {string} target @param {string} method
     */
    const takeId = (target, method)=>{
        for (let tries = 0; tries < 0xfffff; tries++)
        {
            const id = (idBase | nextId) >>> 0;
            nextId = nextId === 0xfffff ? 1 : nextId + 1;
            if (!waiting.has(id) && !late.has(id))
            {
                return id;
            }
        }
        counts.refused++;
        throw new LinkNotSent(callName(target, method), 'every id of this opening is held by a'
            + ' call whose answer may still come');
    };
    /** The deadline of each timed value call, by id: cleared when it settles. */
    const timers = createTimers();

    /**
     * Records not yet written whole, in order, and how far into the first its
     * parts went: the other side frees room as it reads, and it reads while it
     * waits. A thread that may block waits for room; one that may not keeps
     * the rest for its next pump. Each record has its own deadline and what
     * fails its caller if the deadline passes before any of it went; a record
     * begun is finished, its parts being one stream.
     *
     * A record taken back before any of it went leaves by its ticket (`queue.js`).
     *
     * A record's bytes to lend through the stash are `pending`, each where its lend goes in
     * the record and a copy of the bytes, all lent before any of the record goes (`lendRecord`):
     * then they are its `lends`, given back with it where it is taken back. `held` is the
     * bytes of those copies this side keeps of its own (not rooms of the stash), counted
     * with the record as unsent until they are lent or copied into the record.
     *
     * A record whose sender awaits its going (`tellAsync`) has `settle`, called once it is
     * all in the ring, or with the failure that ended it.
     *
     * @type {ReturnType<typeof createQueue<{ record: Uint8Array, until: number,
     *     expire: (() => void) | null, fresh: boolean, lends: number[] | null,
     *     pending: any[] | null, held: number, settle: ((error?: unknown) => void) | null }>>}
     */
    const unsent = createQueue();
    let unsentAt = 0;
    /**
     * Bytes of the records in `unsent` and of the copies they keep for the stash (`held`):
     * what this side holds for a reader that does not read.
     */
    let unsentBytes = 0;
    /**
     * The bytes `pending` keeps of this side's own: its copies, not the rooms of the stash
     * a sender wrote in place (`buffer`).
     *
     * @param {any[] | null} pending
     */
    const heldBy = pending=>{
        let bytes = 0;
        const count = pending === null ? 0 : pending.length;
        for (let k = 1; k < count; k += 2)
        {
            const copy = /** @type {any[]} */ (pending)[k];
            bytes += lender.holdsRoom(copy) ? 0 : copy.length;
        }
        return bytes;
    };
    /** `entry` out of `unsent`: its record and the copies it held no longer counted. @param {{ record: Uint8Array, held: number }} entry */
    const leftUnsent = entry=>{
        unsentBytes -= entry.record.length + entry.held;
    };
    /**
     * The records this opening wrote whole into its ring: a call in place of a method says
     * how many went before it, and the other side handles those first.
     */
    let recordsOut = 0;
    /** Whether this side told its outbound ring it wants room (`wantRoom`). */
    let wantingRoom = false;
    /** Whether a flush is writing: one called from inside it, by what it handles while it waits, leaves the rest to it. */
    let flushing = false;
    /**
     * Room for at least `length` bytes at the end of the record this side writes in
     * its ring (`ring.record`), up to `most`, waited for where the thread may block:
     * the other side may itself be waiting for room in this side's ring, or be in
     * this thread, so while there is none this side reads what came in and serves
     * a side of this thread in place.
     *
     * @param {number} length @param {number} most
     * @param {number} [until]  when a record not begun yet stops waiting
     */
    const roomFor = (length, most, until = Infinity)=>{
        for (let again = false; ; again = true)
        {
            // The room is the wake-up, the time decides: serving what came in
            // runs handlers, which may outlast the call's time; only the first
            // look is made whatever the time.
            if (again && performance.now() >= until)
            {
                throw NOT_SENT;
            }
            const at = outbound.record.reserve(length, most);
            if (at >= 0)
            {
                return at;
            }
            // A part the other side read is room though no record was handed:
            // the room count says what it freed, the records handled what it ran.
            const room = outbound.room();
            const served = servedHere(end.out.control);
            if (pump() > 0 || served > 0 || outbound.room() !== room)
            {
                continue;
            }
            if (served === 0)
            {
                throw new Error(`link: a record of ${length} bytes: the other side is in this`
                    + ' thread and read nothing');
            }
            const left = until - performance.now();
            if (left <= 0)
            {
                throw NOT_SENT;
            }
            const waited = outbound.record.reserveWaiting(length, Math.min(ROOM_LOOK_MS, left),
                most);
            if (waited >= 0)
            {
                // The ring's last look finds room made as its wait ended; the
                // call's time decides whether its record begins in it.
                if (performance.now() >= until)
                {
                    outbound.record.abandon();
                    throw NOT_SENT;
                }
                return waited;
            }
        }
    };
    /**
     * Takes the record of `ticket` (what `send` answered) back from what waits
     * to be sent, where none of it is out: true where it was, so the other
     * side will never run it.
     *
     * @param {number} ticket
     */
    const takeUnsent = ticket=>{
        if (ticket < 0 || (ticket === unsent.headTicket() && unsentAt > 0))
        {
            return false;
        }
        const entry = unsent.remove(ticket);
        if (entry === undefined)
        {
            return false;
        }
        leftUnsent(entry);
        withdrawLends(entry.lends);
        return true;
    };
    /** Every record waiting given up: none of it goes, and the stash takes its lends back. */
    const dropUnsent = ()=>{
        for (const entry of unsent.takeAll())
        {
            withdrawLends(entry.lends);
            entry.settle?.(new LinkClosed('a call told'));
        }
        unsentAt = 0;
        unsentBytes = 0;
    };
    /**
     * Every one of `pending`'s bytes lent, each lend written in `target` where it says:
     * the lends; or null where one finds no room, those taken withdrawn. A record never
     * holds room in the stash while it waits for more: the other side frees a room only
     * once it reads the record that lent it, so a record holding some of its own, or a
     * record behind it holding any, would wait for ever.
     *
     * @param {any[]} pending @param {Uint8Array} target
     */
    const lendAll = (pending, target)=>{
        const into = new DataView(target.buffer, target.byteOffset, target.byteLength);
        /** @type {number[]} */
        const lends = [];
        for (let k = 0; k < pending.length; k += 2)
        {
            const lend = lender.lend(0, pending[k + 1].length, { bytes: pending[k + 1] });
            if (lend < 0)
            {
                withdrawLends(lends);
                return null;
            }
            lends.push(lend);
            into.setFloat64(pending[k], lend, true);
        }
        for (let k = 1; k < pending.length; k += 2)
        {
            counts.lent++;
            counts.lentBytes += pending[k].length;
        }
        return lends;
    };
    /**
     * The bytes `entry` lends, all lent before any of its record goes; where the thread
     * may block, waited for as room in the ring is (`roomFor`): what this side reads
     * meanwhile, its handlers settling, gives the other side's back. Whether they were.
     *
     * @param {NonNullable<ReturnType<typeof unsent.peek>>} entry @param {boolean} block
     */
    const lendRecord = (entry, block)=>{
        const pending = /** @type {any[]} */ (entry.pending);
        for (let again = false; ; again = true)
        {
            if (again && performance.now() >= entry.until)
            {
                throw NOT_SENT;
            }
            const seen = bell.seen();
            entry.lends = lendAll(pending, entry.record);
            if (entry.lends === null && lender.figures().outstanding === 0)
            {
                // Not all at once in a stash that holds nothing of this side's - more bytes
                // than it has, or rooms that do not lie side by side: no wait brings the
                // room, so they cross copied through the ring, as bytes past the stash do.
                const record = unlend(entry.record, pending);
                unsentBytes += record.length - entry.record.length;
                entry.record = record;
                for (let k = 1; k < pending.length; k += 2)
                {
                    place.copied += pending[k].length;
                }
            }
            else if (entry.lends === null)
            {
                if (!block)
                {
                    return false;
                }
                const served = servedHere(end.out.control);
                if (pump() > 0 || served > 0)
                {
                    continue;
                }
                if (served === 0)
                {
                    throw new Error(`link: ${pending.length / 2} values to lend: the other side`
                        + ' is in this thread and gave back no room');
                }
                const left = entry.until - performance.now();
                if (left <= 0)
                {
                    throw NOT_SENT;
                }
                sleep(seen, Math.min(ROOM_LOOK_MS, left), look());
                continue;
            }
            // Lent or copied into the record: its copies are no longer this side's to hold.
            unsentBytes -= entry.held;
            entry.held = 0;
            entry.pending = null;
            return true;
        }
    };
    /**
     * Writes what waits to be written; a ring the other side closed takes
     * nothing more, and what waited goes to nobody. A record not begun whose
     * deadline passed is taken back, its caller failed as not sent; one begun
     * is finished, its parts being one stream. Blocking, a record not begun
     * stops waiting for room at its own deadline (`NOT_SENT`).
     *
     * @param {boolean} block
     */
    const flushIn = block=>{
        if (flushing)
        {
            return;
        }
        flushing = true;
        try
        {
            while (unsent.length > 0)
            {
                const entry = /** @type {NonNullable<ReturnType<typeof unsent.peek>>} */ (
                    unsent.peek());
                // A record already waiting whose time passed is taken back, not
                // sent; the one just handed in tries the ring first, so a time
                // of 0 still sends where the room is there now.
                if (!entry.fresh && unsentAt === 0 && entry.until !== Infinity
                    && performance.now() >= entry.until)
                {
                    unsent.shift();
                    leftUnsent(entry);
                    withdrawLends(entry.lends);
                    entry.expire?.();
                    continue;
                }
                // Its bytes in the stash before any of it goes: no room there is as
                // no room in the ring.
                const lent = entry.pending === null || lendRecord(entry, block);
                const record = entry.record;
                let expired = false;
                // Built in the ring's record, spilling into parts past its longest, its
                // length said so the other side gathers it in one buffer made once; one
                // record that fits goes whole and is read in place.
                while (unsentAt < record.length)
                {
                    const left = record.length - unsentAt;
                    const least = Math.min(outbound.record.maxField, left);
                    if (unsentAt === 0 && lent)
                    {
                        outbound.record.expect(record.length);
                    }
                    let at = lent ? outbound.record.reserve(least, left) : -1;
                    if (at < 0)
                    {
                        entry.fresh = false;
                        if (!block)
                        {
                            if (unsentAt === 0 && entry.until !== Infinity
                                && performance.now() >= entry.until)
                            {
                                unsent.shift();
                                leftUnsent(entry);
                                withdrawLends(entry.lends);
                                entry.expire?.();
                                expired = true;
                            }
                            break;
                        }
                        at = roomFor(least, left, unsentAt === 0 ? entry.until : Infinity);
                    }
                    entry.fresh = false;
                    const length = outbound.record.granted();
                    // A record that goes whole is copied as it is, with no view of a part.
                    outbound.bytes.set(length === record.length ? record
                        : record.subarray(unsentAt, unsentAt + length), at);
                    outbound.record.wrote(length);
                    unsentAt += length;
                }
                if (expired)
                {
                    continue;
                }
                if (unsentAt < record.length)
                {
                    return;
                }
                outbound.record.end();
                recordsOut++;
                counts.sent += outbound.record.parts();
                unsent.shift();
                leftUnsent(entry);
                unsentAt = 0;
                entry.settle?.();
            }
        }
        catch (e){
            if (e instanceof RingClosed)
            {
                dropUnsent();
            }
            throw e;
        }
        finally
        {
            flushing = false;
            // All sent: a release need not ring this side any more.
            if (wantingRoom && unsent.length === 0)
            {
                wantingRoom = false;
                outbound.wantRoom(false);
            }
        }
        if (answersOwed && unsent.length === 0)
        {
            publishAnswers();
        }
    };
    /**
     * `record` waiting to go: its ticket, which takes it back while none of it went.
     *
     * @param {Uint8Array} record @param {number} [until]
     * @param {(() => void) | null} [expire]  what fails its caller if it is not begun by `until`
     * @param {any[] | null} [pending]  its bytes to lend through the stash (`unsent`)
     * @param {((error?: unknown) => void) | null} [settle]  where its sender awaits its going:
     *     then it never blocks
     */
    const send = (record, until = Infinity, expire = null, pending = null, settle = null)=>{
        const copies = heldBy(pending);
        const ticket = unsent.push({ record, until, expire, fresh: unsent.length === 0,
            lends: null, pending, held: copies, settle });
        unsentBytes += record.length + copies;
        counts.unsentBytesPeak = Math.max(counts.unsentBytesPeak, unsentBytes);
        try
        {
            flush(settle === null && mayBlock() && unsent.length === 1);
        }
        catch (e){
            // A send that failed - its time ran out, or the other side, in this thread,
            // read nothing - takes its record back where none of it went: its caller is
            // told it failed, so the other side never runs it.
            takeUnsent(ticket);
            throw e;
        }
        // A serve asleep has to wait for room for it now: its bell is its one wait.
        if (unsent.length > 0 && state.looping)
        {
            bell.ring();
        }
        told();
        return ticket;
    };
    /** The room a record is tried in, in place: as long as the longest sent since, rounded up. */
    let guess = FIRST_GUESS;
    /**
     * Sends a record of `kind`, its words `first` and `second` and `value`.
     * Where nothing waits to go before it, it is written in the ring's room
     * as it is encoded, with no copy: the room tried is as long as the
     * longest record sent since, and one that runs past it is given up and
     * goes as a record of its own, through `send`, as one past the ring's
     * room or longer than it does. A value the codec does not carry throws,
     * nothing sent. The ticket a call takes its record back by before it
     * goes (`takeUnsent`), or -1 where it went.
     *
     * @param {number} kind @param {number} first @param {number} second @param {unknown} value
     * @param {number} [until] @param {(() => void) | null} [expire]
     * @param {((error?: unknown) => void) | null} [settle]  as `send`'s, for a record that waits
     * @param {FixedPart | null} [fixed]  the types `value` is written as, by a method's
     *     fixed schema: its bytes as they are, no codec - a burst told each (a `TELL` whose
     *     `first` counts its calls) one list of them a call
     * @returns {number}
     */
    const sendRecordIn = (kind, first, second, value, until = Infinity, expire = null,
        settle = null, fixed = null)=>
    {
        const repeat = kind === TELL ? first : 0;
        const fixedBytes = fixed === null ? 0 : fixed.bytes * (repeat === 0 ? 1 : repeat);
        // A record of a fixed schema longer than the ring's longest goes as a long value
        // does, in parts (`send`).
        const room = fixed === null ? Math.min(guess, outbound.maxRecord)
            : RECORD_HEAD + fixedBytes;
        if (unsent.length === 0 && !flushing && room <= outbound.maxRecord)
        {
            const at = outbound.reserve(room);
            if (at >= 0)
            {
                const bytes = outbound.bytes;
                let written;
                const copied = place.copied;
                // A getter of the value that sends meanwhile waits behind this
                // record, as the room is this one's until it is committed.
                flushing = true;
                inRing = true;
                try
                {
                    try
                    {
                        if (fixed === null)
                        {
                            written = encodeInto(value, bytes, at + RECORD_HEAD, at + room, place);
                        }
                        else
                        {
                            putFixed(fixed, value, writeView(bytes), at + RECORD_HEAD, repeat);
                            written = fixedBytes;
                        }
                    }
                    catch (e){
                        outbound.abandon();
                        throw e;
                    }
                    // No room in the stash for all its bytes: the record is made apart, as
                    // one past the room tried, and waits for it.
                    if (written >= 0 && (pendingNow.length === 0 || lendAll(pendingNow, bytes)
                        !== null))
                    {
                        putHead(bytes, at, kind, first, second);
                        outbound.commit(RECORD_HEAD + written);
                        recordsOut++;
                    }
                    else
                    {
                        written = -1;
                        outbound.abandon();
                        place.copied = copied;
                    }
                }
                finally
                {
                    pendingNow.length = 0;
                    inRing = false;
                    flushing = false;
                    if (unsent.length > 0)
                    {
                        flushUnlessClosed();
                    }
                }
                if (written >= 0)
                {
                    // An opening's reset is the link's own, not a send its owner made.
                    if (kind !== RESET)
                    {
                        counts.sent++;
                        told();
                    }
                    return -1;
                }
            }
        }
        let record;
        try
        {
            if (fixed === null)
            {
                record = encodeValue(value, RECORD_HEAD, place);
            }
            else
            {
                record = new Uint8Array(RECORD_HEAD + fixedBytes);
                putFixed(fixed, value, new DataView(record.buffer), RECORD_HEAD, repeat);
            }
        }
        catch (e){
            pendingNow.length = 0;
            throw e;
        }
        putHead(record, 0, kind, first, second);
        while (guess < record.length && guess < outbound.maxRecord)
        {
            guess *= 2;
        }
        const pending = pendingNow.length > 0 ? pendingNow.splice(0) : null;
        return send(record, until, expire, pending, settle);
    };
    /**
     * The calls' names this side sent, by target and method: their numbers.
     *
     * @type {Map<string, Map<string, number>>}
     */
    const nameNumbers = new Map();
    let namesSent = 0;
    /** Moved by each reset the other side sends. */
    let nameEpoch = 0;
    /**
     * The number `target` and `method` go by, sent as a name the first time:
     * a call carries a word for them, not their text. For a call whose sender
     * awaits its going (`settle`, `tellAsync`), the name waits to go as the call
     * does, never blocking: in order before it, its failure the call's.
     *
     * @param {string} target @param {string} method
     * @param {((error?: unknown) => void) | null} [settle]
     */
    const nameOf = (target, method, settle = null)=>{
        let ofTarget = nameNumbers.get(target);
        const known = ofTarget?.get(method);
        if (known !== undefined)
        {
            return known;
        }
        // Its number taken before the send: a call the send runs meanwhile (a hook
        // after it, a handler a wait for room serves) names its own with the next.
        const number = namesSent++;
        const epoch = nameEpoch;
        // A method of a fixed schema names its schema with it: the other side reads its
        // calls' bytes by it, and answers by it.
        const fixed = fixedOf(target, method);
        sendRecord(NAME, number, 0, fixed === null ? [target, method]
            : [target, method, fixed.signature], Infinity, null, settle === null ? null : noSettle);
        // A reset taken while the name went (a send that waited for room pumps)
        // started the numbers again: this one is not kept, so no two names
        // ever share a number here.
        if (epoch !== nameEpoch)
        {
            return number;
        }
        if (ofTarget === undefined)
        {
            ofTarget = new Map();
            nameNumbers.set(target, ofTarget);
        }
        ofTarget.set(method, number);
        return number;
    };
    /**
     * Whether a send's failure `e` means what it sent goes to nobody: the other
     * side closed the link, or this thread was said gone (its gone's repair
     * finished the side; a handler that ran on answers into nothing).
     *
     * @param {unknown} e
     */
    const toNobody = e=>e instanceof RingClosed || e instanceof Fenced;
    /**
     * Writes what waits, which goes to nobody once the other side closed the link.
     * With nothing waiting, no room asked for and no answers owed, a flush has
     * nothing to do: every pump looks that much and no more.
     */
    const flushUnlessClosed = ()=>{
        if (unsent.length === 0 && !wantingRoom && !answersOwed)
        {
            return;
        }
        try
        {
            flush(false);
        }
        catch (e){
            if (!toNobody(e))
            {
                throw e;
            }
        }
    };

    /**
     * Answers call `id` with a value, or (`ok` false) the failure thrown. An
     * answer that cannot cross - a handler that returned what the codec does
     * not carry - goes as the failure it is: the caller is told, and the side
     * answering, which serves every call, goes on.
     *
     * @param {number} id @param {boolean} ok @param {any} value
     * @param {FixedPart | null} fixed  the answer's type, a method's of a fixed schema
     */
    const answer = (id, ok, value, fixed)=>{
        // A handler that settles after its side let go of the link's memory answers
        // nobody, and touches nothing of it: its owner may have given it back.
        if (state.let)
        {
            return;
        }
        try
        {
            try
            {
                // An answer of a fixed schema is said so (2): its asker reads its bytes by
                // the type the call's schema says.
                sendRecord(ANSWER, id, !ok ? 0 : fixed === null ? 1 : 2,
                    ok ? value : failureOf(value), undefined, null, null, ok ? fixed : null);
            }
            catch (e){
                if (toNobody(e))
                {
                    throw e;
                }
                sendRecord(ANSWER, id, 0, failureOf(e));
            }
        }
        catch (e){
            // What goes to nobody: the other side closed the link, or this thread
            // was said gone while its handler ran.
            if (!toNobody(e))
            {
                throw e;
            }
        }
    };

    /**
     * Failures an answer met after its handler settled, off any pump: thrown by the
     * side's next pump, as one met by an answer made in it is - a serve fails with
     * it and ends the link - never left to the event loop as a rejection.
     *
     * @type {unknown[]}
     */
    const lateFailures = [];
    /** The failures met late, thrown: apart, so a pump that has none stays small. */
    const throwLate = ()=>{
        throw lateFailures.length === 1 ? lateFailures.pop() : new AggregateError(
            lateFailures.splice(0), 'link: answers that could not be sent');
    };
    /** @param {unknown} e */
    const failedLate = e=>{
        lateFailures.push(e);
        if (!state.let)
        {
            bell.ring();
        }
    };

    /**
     * A failure of a handler of a call told: counted, kept, and handed to the side's
     * hook, or with none thrown by the next pump - never dropped.
     *
     * @param {unknown} e @param {Named | number} named
     */
    const tellFailed = (e, named)=>{
        counts.tellFailures++;
        lastTellFailure = e;
        if (onTellFailure === undefined)
        {
            failedLate(e);
        }
        else if (typeof named === 'number')
        {
            onTellFailure(e, '', String(named));
        }
        else
        {
            onTellFailure(e, named[0], named[1]);
        }
    };
    /**
     * Answers call `id` (`ok` false: with its failure), or with `id` -1, a call told,
     * hands its failure on (`tellFailed`).
     *
     * @param {number} id @param {Named | number} named @param {boolean} ok
     * @param {any} value
     */
    const settleCall = (id, named, ok, value)=>{
        if (id >= 0)
        {
            answer(id, ok, value, typeof named === 'number' ? null : named[2]?.answer ?? null);
        }
        else if (id === IN_PLACE)
        {
            answerInPlace(ok, value, typeof named === 'number' ? null : named[2]?.answer ?? null);
        }
        else if (!ok)
        {
            tellFailed(value, named);
        }
    };
    /**
     * A call run and its answer sent - a call told (`id` -1) answers nobody: the
     * handler's promise where it made one, its answer sent as it settles.
     *
     * @param {number} id @param {Named | number} named  the target and
     *     method its name stood for when the call came, or the number of a name never sent
     * @param {any[] | Unread} args
     * @returns {Promise<unknown> | undefined}
     */
    const dispatch = (id, named, args)=>{
        if (typeof named === 'number')
        {
            notRun(id, named);
            return undefined;
        }
        let result;
        try
        {
            if (args instanceof Unread)
            {
                throw args.error;
            }
            const target = named[0];
            const method = named[1];
            const handler = handlers[target]?.[method];
            if (!handler)
            {
                throw new Error(`link: nothing answers ${target}.${method}`);
            }
            result = handler(...args);
        }
        catch (e){
            settleCall(id, named, false, e);
            return undefined;
        }
        if (typeof result?.then === 'function')
        {
            return settleWhen(result, id, named);
        }
        settleCall(id, named, true, result);
        return undefined;
    };
    /**
     * A call that names a name this opening was never sent, so made for the opening
     * before (`NOT_RUN`): not run. A call is answered so, its caller failed with
     * `LinkNotSent`; a call told is counted (`staleTells`), kept and handed to the side's
     * hook - never thrown by a pump, as the new opening serves on.
     *
     * @param {number} id @param {number} number  the name it names
     */
    const notRun = (id, number)=>{
        if (state.let)
        {
            return;
        }
        if (id === IN_PLACE)
        {
            answerWords(NOT_RUN_FAILURE);
            return;
        }
        if (id < 0)
        {
            counts.staleTells++;
            const e = new LinkNotSent(`a call told of name ${number}`, NOT_RUN);
            lastTellFailure = e;
            onTellFailure?.(e, '', String(number));
            return;
        }
        try
        {
            sendRecord(ANSWER, id, NOT_RUN_ANSWER, undefined);
        }
        catch (e){
            if (!toNobody(e))
            {
                throw e;
            }
        }
    };
    /**
     * A handler's promise settled as `dispatch`'s answer, apart from it: its closures
     * capture what a call answered at once never makes a context for.
     *
     * @param {Promise<unknown>} result @param {number} id
     * @param {Named | number} named
     */
    const settleWhen = (result, id, named)=>result.then(
        (/** @type {any} */ value)=>settleCall(id, named, true, value),
        (/** @type {any} */ e)=>settleCall(id, named, false, e)).catch(failedLate);
    /**
     * The lends of a call's values given back but those its handler kept, once it
     * settled and its answer went - which may be those very bytes.
     *
     * @param {Promise<unknown> | undefined} settling @param {number[]} lends
     */
    const releaseAfter = (settling, lends)=>{
        if (settling === undefined)
        {
            release(lends);
            return;
        }
        const done = ()=>release(lends);
        settling.then(done, done);
    };

    /**
     * The next call of the burst told each at the head of the records taken (`taken`),
     * and what the calls run of it so far settle: the burst stays at the head while its
     * calls run, so a handler that pumps goes on with the burst before any record after
     * it. The list made only at the first call that settles later. `bursts` counts the
     * bursts run to their end, so a run of one sees a pump inside it finish it.
     */
    let burstNext = 0;
    /** @type {Promise<unknown>[] | null} */
    let burstSettling = null;
    let bursts = 0;
    /**
     * Runs the burst at `at`, the head of the records taken - `count` calls of one method,
     * each its own list of arguments - from its next call to its end, here or in a pump a
     * handler of it makes. Before its last call the burst leaves the head, and its lends
     * are given back once every call settled.
     *
     * @param {number} at
     */
    const runBurst = at=>{
        const count = taken[at + 1];
        const named = taken[at + 2];
        const value = taken[at + 3];
        const lists = !(value instanceof Unread) && value !== undefined;
        for (const run = bursts; bursts === run;)
        {
            const k = burstNext++;
            const args = lists ? value[k] : value;
            if (burstNext < count)
            {
                const one = dispatch(-1, named, args);
                if (one !== undefined)
                {
                    (burstSettling ??= []).push(one);
                }
                continue;
            }
            const lends = taken[at + 4];
            const settling = burstSettling;
            burstNext = 0;
            burstSettling = null;
            bursts++;
            leaveHead(at);
            const one = dispatch(-1, named, args);
            if (lends !== null)
            {
                const all = settling ?? [];
                if (one !== undefined)
                {
                    all.push(one);
                }
                releaseAfter(all.length === 0 ? undefined : Promise.allSettled(all), lends);
            }
        }
    };
    /** The failures of this side's calls in place, by number, come before their answers. @type {Map<number, any>} */
    const failures = new Map();
    /**
     * Records taken off the ring and not handled yet, in the order they came,
     * decoded where they lay: a handler that waits for a call of its own pumps
     * again from inside its record, and goes on from here, where the ring's
     * head would hand it that record a second time. A record that does not
     * decode is kept as its error, thrown where it would have been handled -
     * but a call's or an answer's value that does not, which fails that call.
     * Five entries a record, no object of its own: its kind, its two words, its
     * value and the lends of its bytes in the stash (or null); `takenAt` the
     * next to handle and `takenEnd` past the last. The list keeps its length,
     * written over from the start once all is handled, so a record makes no
     * room of it.
     *
     * @type {any[]}
     */
    const taken = [];
    let takenAt = 0;
    let takenEnd = 0;
    /**
     * @param {number} kind @param {number} first @param {any} second @param {any} value
     * @param {number[] | null} lends
     */
    const keepTaken = (kind, first, second, value, lends)=>{
        taken[takenEnd] = kind;
        taken[takenEnd + 1] = first;
        taken[takenEnd + 2] = second;
        taken[takenEnd + 3] = value;
        taken[takenEnd + 4] = lends;
        takenEnd += 5;
    };
    /**
     * The records taken off the ring this side reads since the other side's opening (its
     * reset the first): kept in the side's words, so an opening after this one goes on
     * from it. A call in place of a method waits for the records sent before it.
     */
    let recordsIn = words[mine + TAKEN];
    /** The other side's first call in place of its opening: its calls before ask no order. */
    let slotFloor = Atomics.load(words, theirs + ASKED);
    /**
     * The names the other side sent, by number: each a target and a method, and a method's
     * fixed schema where it has one.
     *
     * @type {Named[]}
     */
    const names = [];
    /**
     * A record read where it lies: its head's words, and its value decoded;
     * a name kept at once, as the calls after it in the ring name it.
     *
     * @param {Uint8Array} bytes @param {number} at @param {number} length  where it lies
     */
    const takeRecord = (bytes, at, length)=>{
        if (length < RECORD_HEAD)
        {
            throw new Error(`link: a record of ${length} bytes, shorter than its head`);
        }
        const kind = bytes[at];
        if (kind > TELL)
        {
            throw new Error(`link: no record is of kind ${kind} (the other side not 1.5?)`);
        }
        const first = wordAt(bytes, at + 1);
        const second = wordAt(bytes, at + 5);
        // A call's bytes lent are its handler's while it runs; any other's copied out.
        copying = kind !== CALL && kind !== TELL;
        takenLends = null;
        let value;
        try
        {
            // A call of a method of a fixed schema, or its answer, is its bytes as its types
            // say: read straight from where they lie, no codec. A late answer of one, its
            // call no longer waiting, is read by nobody.
            // A call that names a name this opening was never sent is not read at all: it
            // was made for the opening before, and is not run (`notRun`).
            /** @type {FixedPart | null | undefined} null: none to read */
            let fixed;
            if (kind === CALL || kind === TELL)
            {
                const named = names[second];
                fixed = named === undefined ? null : named[2]?.args;
            }
            else if (kind === ANSWER && second === 2)
            {
                fixed = answerOf(waiting.get(first));
            }
            value = fixed === undefined ? decodeValue(bytes, at + RECORD_HEAD, at + length, place)
                : fixed === null ? undefined
                    : readFixed(fixed, readView(bytes), at + RECORD_HEAD, length - RECORD_HEAD,
                        kind === TELL ? first : 0);
        }
        catch (e){
            release(takenLends);
            takenLends = null;
            // Its head read, a call or an answer whose value does not decode (bytes lent by
            // a thread said gone) fails that call, not the link.
            if (kind !== CALL && kind !== TELL && kind !== ANSWER)
            {
                throw e;
            }
            value = new Unread(e);
        }
        if (kind === NAME)
        {
            if (value.length > 2)
            {
                names[first] = [value[0], value[1], schemaOf(value[2])];
                return;
            }
            names[first] = value;
            return;
        }
        if (kind === RESET)
        {
            // Counted from the reset, the opening's first record; its calls in place from
            // the first it made.
            recordsIn = 0;
            slotFloor = second;
            names.length = 0;
            nameNumbers.clear();
            namesSent = 0;
            nameEpoch++;
            late.clear();
            return;
        }
        // A call keeps the name its number stands for now: a reset and names taken
        // after it, before it is handled, are another opening's.
        keepTaken(kind, first, kind === CALL || kind === TELL ? names[second] ?? second : second,
            value, takenLends);
        takenLends = null;
    };
    /**
     * A record where it lies in the ring, no view made of it (`drainAt`); one
     * that came in parts, gathered by the ring. A record cut - the side that
     * sent its parts opened anew, its first record its reset - is never handed.
     *
     * @param {Uint8Array} bytes @param {number} at @param {number} length
     */
    const take = (bytes, at, length)=>{
        try
        {
            takeRecord(bytes, at, length);
        }
        catch (e){
            keepTaken(UNREADABLE, 0, 0, e, null);
        }
        recordsIn = (recordsIn + 1) | 0;
        words[mine + TAKEN] = recordsIn;
    };
    /**
     * A record taken: `first` a call's or an answer's id, or a word call's
     * number; `second` a call's name, or whether an answer is a value.
     *
     * @param {number} kind @param {number} first @param {number} second @param {any} value
     * @param {number[] | null} lends
     */
    const handle = (kind, first, second, value, lends)=>{
        if (kind === UNREADABLE)
        {
            throw value;
        }
        if (kind === CALL || kind === TELL)
        {
            const id = kind === CALL ? first : -1;
            if (lends === null)
            {
                dispatch(id, second, value);
                return;
            }
            // Given back however the handler ends, a throw of its answer's send included.
            let settling;
            try
            {
                settling = dispatch(id, second, value);
            }
            finally
            {
                releaseAfter(settling, lends);
            }
            return;
        }
        if (kind === WORDS_FAILED)
        {
            failures.set(first, value);
            return;
        }
        const id = first;
        const ok = second !== 0;
        const call = waiting.get(id);
        if (call === undefined)
        {
            late.delete(id);
        }
        else
        {
            waiting.delete(id);
            timers.clear(id);
            if (second === NOT_RUN_ANSWER)
            {
                call.reject(new LinkNotSent(callName(call.target, call.method), NOT_RUN));
            }
            else if (value instanceof Unread)
            {
                call.reject(/** @type {Error} */ (value.error));
            }
            else if (ok)
            {
                call.resolve(value);
            }
            else
            {
                call.reject(value);
            }
        }
    };

    /**
     * A side's slots where they lie: each one's words and bytes, request and
     * answer, made once.
     *
     * @param {number} side
     */
    const slotsOf = side=>Array.from({ length: slots }, (_, slot)=>{
        const at = side + CALLS_HEAD + slot * (SLOT_HEAD + 2 * size);
        return { at, request: words.subarray(at + SLOT_HEAD, at + SLOT_HEAD + size),
            answer: words.subarray(at + SLOT_HEAD + size, at + SLOT_HEAD + 2 * size),
            requestBytes: new Uint8Array(words.buffer, words.byteOffset + (at + SLOT_HEAD) * 4,
                size * 4),
            answerBytes: new Uint8Array(words.buffer,
                words.byteOffset + (at + SLOT_HEAD + size) * 4, size * 4),
            requestView: new DataView(words.buffer, words.byteOffset + (at + SLOT_HEAD) * 4,
                size * 4),
            answerView: new DataView(words.buffer, words.byteOffset
                + (at + SLOT_HEAD + size) * 4, size * 4),
            /** The answer's bytes as last read, made again only when their length changes. */
            answered: /** @type {Uint8Array} */ (new Uint8Array(0)) };
    });
    const mySlots = slotsOf(mine);
    const theirSlots = slotsOf(theirs);
    /** @param {number} n */
    const slotOf = n=>n & (slots - 1);

    /** The other side's calls this side took, and whether one taken is not answered yet. */
    let callsTaken = Atomics.load(words, theirs + ANSWERED);
    let holding = false;

    /**
     * Answers the call taken with the `length` bytes its answer holds, or
     * with `failure`, sent as a value before the answer's count: the asking
     * side has it when it sees the answer.
     *
     * @param {unknown} [failure] @param {number} [length]
     */
    const answerWordsIn = (failure, length = size * 4)=>{
        if (!holding)
        {
            throw new Error('link: an answer with no call taken');
        }
        const notRunHere = failure === NOT_RUN_FAILURE;
        if (failure !== undefined && !notRunHere)
        {
            try
            {
                sendRecord(WORDS_FAILED, callsTaken, 0, failureOf(failure));
            }
            catch (e){
                if (!toNobody(e))
                {
                    throw e;
                }
            }
        }
        const at = theirSlots[slotOf(callsTaken)].at;
        holding = false;
        words[at + FAILED] = failure === undefined ? 0 : notRunHere ? NOT_RUN_IN_PLACE : 1;
        words[at + ANSWER_BYTES] = failure === undefined ? length : 0;
        callsTaken = (callsTaken + 1) | 0;
        // Within a pass over the calls waiting, the count goes out once, at its end.
        if (passing)
        {
            answersOwed = true;
            return;
        }
        publishAnswers();
    };
    /**
     * Whether a pass over the calls in place waiting runs (`serveSlots`): the answers it
     * gives are published together, one count and one ring, as it ends - or before
     * anything of this side waits meanwhile, as the other side may need one of them to
     * answer what this side waits for: every wait pumps first, and a pump's flush
     * publishes what is owed (`flushIn`).
     */
    let passing = false;
    /** Whether answers in place are given and their count not published yet. */
    let answersOwed = false;
    /**
     * Publishes the count of the other side's calls answered, once what this
     * side sent before them is all in the ring: a failure goes as a record
     * before its answer, and a side that cannot block keeps what has no room
     * yet for its next pump (`unsent`); published sooner, the asker would see
     * the answer and look for a failure not there.
     */
    const publishAnswers = ()=>{
        if (unsent.length > 0)
        {
            answersOwed = true;
            return;
        }
        answersOwed = false;
        Atomics.store(words, theirs + ANSWERED, callsTaken);
        sent(outbound.bell.ring());
    };
    /** The other side's next call, once one waits and is not taken yet: its request. */
    const takeWordsIn = ()=>{
        // A call of a method is the link's own to answer (`serveSlots`).
        if (holding || Atomics.load(words, theirs + ASKED) === callsTaken
            || words[theirSlots[slotOf(callsTaken)].at + METHOD] !== 0)
        {
            return null;
        }
        holding = true;
        return theirSlots[slotOf(callsTaken)].request;
    };
    /**
     * Answers the call in place taken (`holding`), a method's: its answer written as its
     * schema says, or its failure - an answer not of its type is one - sent before the
     * answer's count. One that settles later, off any pump, rings this side, so a serve
     * asleep takes the calls behind it.
     *
     * @param {boolean} ok @param {any} value @param {FixedPart | null} fixed
     */
    const answerInPlace = (ok, value, fixed)=>{
        if (state.let)
        {
            return;
        }
        if (ok)
        {
            try
            {
                putFixed(/** @type {FixedPart} */ (fixed), value,
                    theirSlots[slotOf(callsTaken)].answerView, 0);
                answerWords(undefined, /** @type {FixedPart} */ (fixed).bytes);
                if (inside === 0)
                {
                    bell.ring();
                }
                return;
            }
            catch (e){
                if (!holding)
                {
                    throw e;
                }
                value = e;
            }
        }
        answerWords(failureOf(value));
        if (inside === 0)
        {
            bell.ring();
        }
    };
    /**
     * Answers the call of words in `slot` with the handler.
     *
     * @param {ReturnType<typeof slotsOf>[number]} slot
     */
    const serveWord = slot=>{
        holding = true;
        let failure;
        let length = size * 4;
        try
        {
            const said = /** @type {WordsHandler} */ (wordsHandler)(slot.request, slot.answer,
                words[slot.at + REQUEST_BYTES]);
            if (said !== undefined)
            {
                if (!(said >= 0 && said <= size * 4))
                {
                    throw new RangeError(
                        `link: an answer of ${said} bytes, a slot holds ${size * 4}`);
                }
                length = said;
            }
        }
        catch (e){
            failure = e ?? new Error('link: a call in place failed');
        }
        answerWords(failure, length);
    };
    /**
     * Runs the call of method `number` in `slot`, its arguments read where they lie; its
     * answer is written there as it settles (`answerInPlace`).
     *
     * @param {ReturnType<typeof slotsOf>[number]} slot @param {number} number
     */
    const serveMethod = (slot, number)=>{
        holding = true;
        const named = names[number];
        const fixed = named?.[2];
        /** @type {any[] | Unread} */
        let args;
        try
        {
            if (fixed === undefined)
            {
                throw new Error(`link: a call in place names ${number}, no method of a fixed`
                    + ' schema');
            }
            args = /** @type {any[]} */ (readFixed(fixed.args, slot.requestView, 0,
                words[slot.at + REQUEST_BYTES]));
        }
        catch (e){
            args = new Unread(e);
        }
        dispatch(IN_PLACE, named ?? number, args);
    };
    /**
     * Answers the other side's calls in place waiting, in their order: a call of words with
     * the handler where this side has one (else it waits for `takeWords`), a call of a
     * method by its handler, once the records its side sent before it are handled - as
     * a value call it is, in order with the others. How many.
     */
    const serveSlots = ()=>{
        if (holding || Atomics.load(words, theirs + ASKED) === callsTaken)
        {
            return 0;
        }
        // A pass inside a pass - a handler that pumps - leaves the publishing to the outer.
        if (passing)
        {
            return serveSlotsIn();
        }
        passing = true;
        try
        {
            return serveSlotsIn();
        }
        finally
        {
            passing = false;
            if (answersOwed && unsent.length === 0)
            {
                publishAnswers();
            }
        }
    };
    /** `serveSlots`'s pass itself. */
    const serveSlotsIn = ()=>{
        let count = 0;
        // Each turn looks again: what it ran - a handler that pumps - may take calls.
        for (;;)
        {
            if (holding || Atomics.load(words, theirs + ASKED) === callsTaken)
            {
                break;
            }
            const slot = theirSlots[slotOf(callsTaken)];
            const method = words[slot.at + METHOD];
            if (method === 0)
            {
                if (wordsHandler === undefined)
                {
                    break;
                }
                serveWord(slot);
                count++;
                continue;
            }
            // Its records before it are in the ring, written before its count: taken
            // and handled first. A call of an opening before this one's asks no order.
            const ahead = ((callsTaken - slotFloor) | 0) < 0 ? 0
                : (words[slot.at + MARK] - recordsIn) | 0;
            if (ahead > 0)
            {
                const got = inbound.drainAt(take, ahead);
                if (got === 0)
                {
                    break;
                }
                count += got;
                handleTaken();
                continue;
            }
            count++;
            serveMethod(slot, method - 1);
        }
        return count;
    };

    /** This side's calls in place: how many it sent; whose each slot's answer is, and its call's number. */
    let callsSent = Atomics.load(words, mine + ASKED);
    const owners = new Uint8Array(slots);
    const numbers = new Int32Array(slots);
    /** For a slot whose answer a promise takes: its reader and its promise's ends. */
    const laterReads = /** @type {((answer: Uint8Array) => any)[]} */ (new Array(slots).fill(null));
    const laterResolves = /** @type {((value: any) => void)[]} */ (new Array(slots).fill(null));
    const laterRejects = /** @type {((reason: any) => void)[]} */ (new Array(slots).fill(null));
    /** The deadline of each timed call in place, by slot: cleared when it settles. */
    const laterTimers = createTimers();
    /**
     * A call in place's time: where it runs out first, its answer goes to nobody
     * and the call fails as not answered; the slot keeps its place in the order
     * of answers. Out of `callBytes`, so that a call with no time makes no closure.
     *
     * @param {number} slot @param {number} until @param {number} timeoutMs
     * @param {(error: Error) => void} own  this call's reject: the slot's may be the
     *     next call's by the time its time ends
     */
    const armLater = (slot, until, timeoutMs, own)=>{
        laterTimers.arm(slot, until, ()=>{
            if (laterRejects[slot] !== own)
            {
                return;
            }
            laterReads[slot] = ()=>undefined;
            laterResolves[slot] = laterRejects[slot] = ()=>{};
            own(new LinkNotAnswered('a call in place', timeoutMs));
        });
    };
    let later = 0;
    /** Whether the word call is out, or being sent, and its number. */
    let wordsOut = false;
    let wordsSending = false;
    let wordsNumber = 0;
    /**
     * The word call's request as written (`request`), and as it is sent: a
     * slot is the other side's to read once its call is out, and the slot the
     * next call takes may still hold one, so the request is written here and
     * copied in once the slot is free; taken before the wait for it, as a
     * call handled meanwhile may write the next.
     */
    const requestWords = new Int32Array(size);
    const sendingWords = new Int32Array(size);

    /** Whether this side's call `n` is answered. @param {number} n */
    const callIn = n=>((Atomics.load(words, mine + ANSWERED) - n) | 0) > 0;

    /**
     * The answer of call `n`, in slot `slot`, read by `read` where it lies,
     * the slot free again; its failure thrown.
     *
     * @template T @param {number} slot @param {number} n @param {(answer: Uint8Array) => T} read
     * @param {string} [what]  the call, as a refusal names it, or with `method` its target
     * @param {string} [method]  a method's, its name made only where a refusal says it
     * @returns {T}
     */
    const finish = (slot, n, read, what = 'a call in place', method = undefined)=>{
        const one = mySlots[slot];
        if (words[one.at + FAILED] !== 0)
        {
            owners[slot] = FREE;
            if (words[one.at + FAILED] === NOT_RUN_IN_PLACE)
            {
                throw new LinkNotSent(saidOf(what, method), NOT_RUN);
            }
            // Its failure was sent before its answer: with the answer seen, it is in.
            if (!failures.has(n))
            {
                pump();
            }
            const failure = failures.get(n) ?? new Error('link: a call in place failed');
            failures.delete(n);
            throw failure;
        }
        const length = words[one.at + ANSWER_BYTES];
        if (one.answered.length !== length)
        {
            one.answered = one.answerBytes.subarray(0, length);
        }
        // The answer lies in the slot until it is read: a call made inside
        // the read is refused rather than written over it.
        owners[slot] = READING;
        try
        {
            return read(one.answered);
        }
        finally
        {
            owners[slot] = FREE;
        }
    };

    /** Answers come for calls whose promise takes them: settled, oldest first. */
    const settleLater = ()=>{
        for (let k = 0; k < slots && later > 0; k++)
        {
            const slot = slotOf(callsSent + k);
            if (owners[slot] !== LATER || !callIn(numbers[slot]))
            {
                continue;
            }
            later--;
            laterTimers.clear(slot);
            const read = laterReads[slot];
            const resolve = laterResolves[slot];
            const reject = laterRejects[slot];
            laterReads[slot] = laterResolves[slot] = laterRejects[slot] = /** @type {any} */ (null);
            let value;
            try
            {
                value = finish(slot, numbers[slot], read);
            }
            catch (e){
                reject(e);
                continue;
            }
            resolve(value);
        }
    };

    /**
     * Handles everything the other side sent: its calls, its word call where
     * this side has a handler for them, and the answers to this side's calls.
     * How many there were.
     */
    const pumpIn = ()=>{
        if (lateFailures.length > 0)
        {
            throwLate();
        }
        flushUnlessClosed();
        // Closed looked at before the drain: a close seen first has every record
        // written before it in the drain after it. Looked at after, a last record
        // and the close could both land between the two, and go unread.
        const wasClosed = inbound.closed();
        let count = inbound.drainAt(take);
        if (takenAt < takenEnd)
        {
            handleTaken();
        }
        // A side with no handler of words looks at its calls in place only once the other
        // side said it calls methods there: a plain load, no fence, set before that side's
        // first such call is counted, so the pump its ring wakes sees it.
        if (wordsHandler !== undefined || words[theirs + CALLS_METHODS] !== 0)
        {
            count += serveSlots();
        }
        if (later > 0)
        {
            settleLater();
        }
        // Closed by the other side, read to its last word: this side ends too,
        // its calls failed closed, whoever pumps it. A serve ends it as it leaves.
        if (!state.looping && !state.ended && wasClosed)
        {
            stop();
            endOnce();
        }
        return count;
    };
    /** The records taken and not handled yet, handled in the order they came. */
    const handleTaken = ()=>{
        // Each turn looks again: a handler's own pump moves the head (`leaveHead`).
        for (let at = takenAt; at < takenEnd; at = takenAt)
        {
            const kind = taken[at];
            const first = taken[at + 1];
            // A burst told each runs at the head, a call at a time (`runBurst`).
            if (kind === TELL && first > 0)
            {
                runBurst(at);
                continue;
            }
            const second = taken[at + 2];
            const value = taken[at + 3];
            const lends = taken[at + 4];
            leaveHead(at);
            handle(kind, first, second, value, lends);
        }
    };
    /**
     * The record at the head of those taken, `at`, handled: what it held let go of, and
     * where all is handled the list starts again, for what a handler's own pump takes.
     *
     * @param {number} at
     */
    const leaveHead = at=>{
        taken[at + 3] = undefined;
        taken[at + 4] = null;
        takenAt = at + 5;
        if (takenAt === takenEnd)
        {
            takenAt = 0;
            takenEnd = 0;
        }
    };

    /**
     * What this side asked of the other with values, by target, then method:
     * how often, and how long it was blocked for an answer. Keyed by the two
     * strings the call is given, so a call makes no name; `figures` makes them.
     *
     * @type {Map<string, Map<string, { count: number, waitedMs: number }>>}
     */
    const askedOf = new Map();
    /** @param {string} target @param {string} method @param {number} waitedMs */
    const note = (target, method, waitedMs)=>{
        let ofTarget = askedOf.get(target);
        if (ofTarget === undefined)
        {
            ofTarget = new Map();
            askedOf.set(target, ofTarget);
        }
        let entry = ofTarget.get(method);
        if (entry === undefined)
        {
            entry = { count: 0, waitedMs: 0 };
            ofTarget.set(method, entry);
        }
        entry.count++;
        entry.waitedMs += waitedMs;
    };

    /**
     * Whether `serve` goes on, whether its loop runs, and whether the link is
     * closed: an object, so the loop reads what `close` wrote.
     */
    /**
     * `let`: whether the side let go of the link's memory - its end released, nothing
     * of it read or written from then on, as at its end or a close.
     */
    const state = { serving: false, looping: false, closed: false, ended: false, let: false,
        closeLater: false };
    const closed = ()=>state.closed || inbound.closed();
    /**
     * The link stops for this side, the one way it does - closed here, seen
     * closed by the other side, or a serve that failed: no call is admitted,
     * the in-thread server is withdrawn, and both rings are closed, which
     * wakes the other side and every wait of this one.
     */
    const stop = ()=>{
        state.serving = false;
        state.closed = true;
        withdraw();
        // A side taken over by another opening ends here alone: the link is the
        // new opening's, and a zombie's end or failure closes nothing of it.
        if (!state.let && guard.holds())
        {
            outbound.close();
            inbound.close();
        }
    };
    /**
     * A value call's first look: closed where the side let go of the link's memory
     * (its end may be another's since), else refused where its thread was said gone.
     *
     * @param {string} target @param {string} method
     */
    const checkOpen = (target, method)=>{
        if (state.let)
        {
            throw new LinkClosed(callName(target, method));
        }
        guard.check();
    };
    /**
     * The link's memory let go of, once: what waited to be sent given up, the stashes'
     * ends closed - lends sent are left for the other side to read, and those this side
     * held done - and the end released, read and written no more.
     */
    const letGo = ()=>{
        if (!state.let)
        {
            state.let = true;
            try
            {
                dropUnsent();
                held.clear();
                lender.close({ leave: true });
                borrower.close();
            }
            catch (e){
                // A thread said gone: its repair finished both stashes' sides.
                if (!(e instanceof Fenced))
                {
                    throw e;
                }
            }
            finally
            {
                for (const quit of sleepers)
                {
                    bell.quit(quit);
                }
                guard.release();
                released.settle();
            }
        }
    };
    /** What `whenReleased` answers until the side lets go: made at the first asking. */
    const released = { promise: /** @type {Promise<void> | null} */ (null), settle: ()=>{} };
    /**
     * This side's calls on this thread's stack that read or write its range - a pump, a
     * send, a blocking wait on its bell - inside its end (`openEnd`) where they touch its
     * rings and slots. A close made inside one (a handler it runs, a hook of the thread's
     * that serves while it sleeps) only marks the side closed: the outermost finishes the
     * close as it leaves, after its own last access.
     */
    let inside = 0;
    const enterSide = ()=>{
        guard.enter();
        inside++;
    };
    /** Out of a call inside the side: a close made inside, finished as the last act. */
    const leaveInside = ()=>{
        if (--inside === 0 && state.closeLater)
        {
            finishClose();
        }
    };
    const leaveSide = ()=>{
        guard.leave();
        leaveInside();
    };
    /**
     * A blocking wait on the side's bell, inside the side as a pump is.
     *
     * @param {number} seen @param {number} timeoutMs @param {number} [spin]
     */
    const sleep = (seen, timeoutMs, spin)=>{
        inside++;
        try
        {
            return bell.wait(seen, timeoutMs, spin);
        }
        finally
        {
            leaveInside();
        }
    };
    /**
     * The side's waits on its bell on the event loop - a serve's, each `idleAsync`'s -
     * by what a close ends each at once (`Doorbell.quit`): the side lets go of its range
     * only once none of them can touch it.
     *
     * @type {Set<WaitQuit>}
     */
    const sleepers = new Set();
    /**
     * A wait on the side's bell on the event loop, which a close ends at once: `closed`.
     *
     * @param {number} seen @param {number} [timeoutMs]
     */
    const sleepAsync = async(seen, timeoutMs)=>{
        const quit = { asleep: false, ended: false };
        sleepers.add(quit);
        try
        {
            return await bell.waitAsync(seen, timeoutMs, quit);
        }
        finally
        {
            sleepers.delete(quit);
        }
    };
    /**
     * A close's work past `stop`: the side ended, or where a serve runs, its wait
     * ended and the other side's last word read here, then the memory let go of.
     */
    const finishClose = ()=>{
        state.closeLater = false;
        if (!state.looping)
        {
            endOnce();
        }
        else if (!state.let)
        {
            try
            {
                lastRead();
            }
            finally
            {
                letGo();
            }
        }
    };
    /** The side's end, once: after `stop`, and after a serve's last read. */
    const endOnce = ()=>{
        if (!state.ended)
        {
            state.ended = true;
            ended();
        }
    };

    /**
     * Blocks until the value call `id` is answered, or with `id` 0 this side's
     * call in place `n`, handling everything the other side sends meanwhile;
     * past `until` it throws. One loop for both, made with no closure: the
     * call in place's is the hot path.
     *
     * @param {number} id @param {number} until @param {string} what @param {number} timeoutMs
     * @param {number} [n] @param {boolean} [beforeSend]  a wait for a slot, before the call went
     * @param {string} [method]  with `what` its target: a value call's name, made only
     *     where a failure says it (`saidOf`)
     */
    const waitFor = (id, until, what, timeoutMs, n = 0, beforeSend = false, method = undefined)=>{
        // Inside the side for all of it: a close made meanwhile is finished as it leaves.
        inside++;
        try
        {
            for (;;)
            {
                const seen = bell.seen();
                pump();
                if (id === 0 ? callIn(n) : !waiting.has(id))
                {
                    break;
                }
                // Closed while it waited, by a call it answered meanwhile, or by
                // the other side, which will answer nothing now.
                if (closed())
                {
                    throw new LinkClosed(saidOf(what, method));
                }
                // The other side is in this thread, which this wait holds: it
                // answers here, or never.
                const served = servedHere(end.out.control);
                if (served > 0)
                {
                    continue;
                }
                if (served === 0)
                {
                    throw new Error(`link: ${saidOf(what, method)}: the other side is in this`
                        + ' thread and answered nothing in place');
                }
                const left = until - performance.now();
                if (left <= 0)
                {
                    throw beforeSend ? notSent(saidOf(what, method), timeoutMs)
                        : new LinkNotAnswered(saidOf(what, method), timeoutMs);
                }
                if (bell.wait(seen, left, look()) === 'woke')
                {
                    counts.slept++;
                }
            }
        }
        catch (e){
            leaveInside();
            throw e;
        }
        // Left on each way out, with no finally: its copy of the exit was a call in
        // place's every wait (2% of an askBytes in one thread).
        leaveInside();
    };

    /**
     * The side's end, the one way it ends - closed here, or once `serve` has
     * read the other side's last word: every call still waiting fails, since
     * nothing will answer it now, and the side lets go of all it held for
     * them - records not sent, a record coming in parts, calls taken and not
     * handled, the readers and promises of calls in place - so an owner that
     * keeps a closed side keeps none of it.
     */
    const ended = ()=>{
        letGo();
        late.clear();
        for (const [id, call] of [...waiting])
        {
            waiting.delete(id);
            timers.clear(id);
            call.reject(new LinkClosed(callName(call.target, call.method)));
        }
        for (let slot = 0; slot < slots; slot++)
        {
            if (owners[slot] === LATER)
            {
                laterTimers.clear(slot);
                owners[slot] = FREE;
                later--;
                laterRejects[slot](new LinkClosed('a call in place'));
            }
            laterReads[slot] = laterResolves[slot] = laterRejects[slot] = /** @type {any} */ (null);
        }
        taken.length = 0;
        takenAt = 0;
        takenEnd = 0;
        burstNext = 0;
        burstSettling = null;
    };

    /**
     * The slot of this side's next call in place, once it is free: an answer
     * a promise takes is settled, and one not in yet waited for where this
     * thread may block. A slot whose answer a wait or the word call is to
     * take - a wait this call is made inside of - is not freed by waiting:
     * every slot out is said.
     *
     * @param {string} what  @param {number} [until]  a blocking call's deadline, waited to
     * @param {number} [timeoutMs]  that call's time, which a slot not freed by then says
     */
    const claim = (what, until = Infinity, timeoutMs = Infinity)=>{
        if (closed())
        {
            throw new LinkClosed(what);
        }
        // The next call's slot, looked at again after every wait: a call
        // handled while this one waited may have sent calls of its own.
        for (let slot = slotOf(callsSent), again = false; ; slot = slotOf(callsSent), again = true)
        {
            // As a record's room: the first look whatever the time, then the
            // time decides; settling earlier answers runs their readers.
            if (again && performance.now() >= until)
            {
                throw notSent(what, timeoutMs);
            }
            if (owners[slot] === FREE)
            {
                return slot;
            }
            if (owners[slot] !== LATER || !mayBlock())
            {
                throw new Error(`link: ${what}: every call in place is out (${slots})`);
            }
            if (callIn(numbers[slot]))
            {
                settleLater();
            }
            else
            {
                waitFor(0, until, what, timeoutMs, numbers[slot], true);
            }
        }
    };

    /** Throws where `slot` is not the next call's, free. @param {number} slot */
    const ownSlot = slot=>{
        if (slot !== slotOf(callsSent) || owners[slot] !== FREE)
        {
            throw new Error(`link: call ${callsSent} sent from slot ${slot}, not its own free one`);
        }
    };
    /**
     * Sends the request written into `slot`, `length` bytes, its answer taken
     * by `owner`: the call's number. A call of a method says its name's number and 1,
     * and the records sent before it, which the other side handles first.
     *
     * @param {number} slot @param {number} length @param {number} owner @param {number} [method]
     */
    const sendInPlaceIn = (slot, length, owner, method = 0)=>{
        ownSlot(slot);
        const n = callsSent;
        const at = mySlots[slot].at;
        words[at + REQUEST_BYTES] = length;
        words[at + METHOD] = method;
        // The order a method's call keeps with the records before it; a call of words
        // keeps none, and its mark is read by nobody.
        if (method !== 0)
        {
            words[at + MARK] = recordsOut;
            if (words[mine + CALLS_METHODS] === 0)
            {
                words[mine + CALLS_METHODS] = 1;
            }
        }
        owners[slot] = owner;
        numbers[slot] = n;
        callsSent = (callsSent + 1) | 0;
        Atomics.store(words, mine + ASKED, callsSent);
        sent(outbound.bell.ring());
        return n;
    };

    /** The bytes the last `writeRequest` wrote: read straight after it. */
    let requestLength = 0;
    /**
     * Writes `request` into the next slot, once it is free: the slot, its
     * length in `requestLength`.
     *
     * @param {ArrayLike<number>} request @param {string} what
     * @param {number} [until] @param {number} [timeoutMs]  a blocking call's, as `claim` takes them
     */
    const writeRequestIn = (request, what, until = Infinity, timeoutMs = Infinity)=>{
        let bytes = bytesOf(request, 'link');
        if (bytes.length > size * 4)
        {
            throw new RangeError(
                `link: ${what} of ${bytes.length} bytes, a slot holds ${size * 4}`);
        }
        // A wait for a slot handles calls, which may write the caller's bytes
        // again (a client reusing one scratch): the request is the link's own
        // before it waits. A free slot takes it as it is.
        if (owners[slotOf(callsSent)] !== FREE)
        {
            bytes = Uint8Array.from(bytes);
        }
        const slot = claim(what, until, timeoutMs);
        mySlots[slot].requestBytes.set(bytes);
        requestLength = bytes.length;
        return slot;
    };

    /**
     * What fails a call as not sent once its deadline passes before its record
     * begins to go; the other side never runs it. A record begun is finished,
     * its parts one stream. Made apart from `sendCall`, so that a call with no
     * deadline carries none of what this needs.
     *
     * @param {number} id @param {string} what @param {(error: Error) => void} reject
     * @param {number} timeoutMs
     */
    const expiring = (id, what, reject, timeoutMs)=>()=>{
        if (!waiting.has(id))
        {
            return;
        }
        waiting.delete(id);
        timers.clear(id);
        reject(notSent(what, timeoutMs));
    };
    /**
     * Sends call `id`, its answer to `resolve` or `reject`; a link closed
     * fails it with `LinkClosed`, which it throws.
     *
     * @param {number} id @param {string} target @param {string} method @param {any[]} args
     * @param {(value: any) => void} resolve @param {(error: Error) => void} reject
     * @param {number} until  when it fails not answered, Infinity for never
     * @param {number} timeoutMs  the wait it was given, for the error
     * @returns {number}  the ticket its record is taken back by (`takeUnsent`), -1 where it went
     */
    const sendCall = (id, target, method, args, resolve, reject, until, timeoutMs)=>{
        // Its name made only for an error: not a string a call.
        let ticket = -1;
        try
        {
            if (state.closed)
            {
                throw new RingClosed();
            }
            if (waiting.size >= waitingLimit)
            {
                counts.refused++;
                throw new LinkNotSent(callName(target, method), `${waiting.size} calls wait`
                    + ' for their answers already, the most this side admits');
            }
            // What waits already, not this record: one call, however long, is
            // always admitted, and a side holds at most its bound and one record.
            // Refused before it is encoded.
            if (unsentBytes >= unsentLimit)
            {
                counts.refused++;
                throw new LinkNotSent(callName(target, method), `${unsentBytes} bytes wait`
                    + ` for room to go already, the ${unsentLimit} this side admits`);
            }
            // Its schema, where it has one, is found again by its name as its answer comes:
            // no word more a call waiting.
            const fixed = fixedOf(target, method);
            waiting.set(id, { resolve, reject, target, method });
            counts.waitingPeak = Math.max(counts.waitingPeak, waiting.size);
            ticket = sendRecord(CALL, id, nameOf(target, method), args, until,
                until === Infinity ? null : expiring(id, callName(target, method), reject,
                    timeoutMs), null, fixed === null ? null : fixed.args);
            return ticket;
        }
        catch (e){
            waiting.delete(id);
            // Taken back where none of it went, whatever ended it: the other
            // side never runs it, and its bytes no longer count as unsent.
            takeUnsent(ticket);
            if (e === NOT_SENT)
            {
                throw notSent(callName(target, method), timeoutMs);
            }
            throw e instanceof RingClosed ? new LinkClosed(callName(target, method)) : e;
        }
    };

    /**
     * Sends a call told: no id, no waiting record, so no bound on calls waiting refuses
     * it, nor one on bytes unsent - it waits for room, never dropped. The ticket, -1
     * where it went at once; a link closed is `LinkClosed`. A burst of them (`tellEach`)
     * is one record, its first word the count of its calls, its value their lists - for a
     * method of a fixed schema their arguments one after another.
     *
     * @param {string} target @param {string} method @param {any[]} args
     * @param {((error?: unknown) => void) | null} settle
     * @param {number} [count]  a burst's calls (`tellEach`), `args` a list of each one's; 0 one
     */
    const sendTell = (target, method, args, settle, count = 0)=>{
        try
        {
            const fixed = fixedOf(target, method);
            const name = nameOf(target, method, settle);
            return sendRecord(TELL, count, name, args, Infinity, null, settle,
                fixed === null ? null : fixed.args);
        }
        catch (e){
            throw e instanceof RingClosed ? new LinkClosed(callName(target, method)) : e;
        }
    };

    /** The call `sendNow` sends, set just before its promise is made. */
    let callId = 0;
    let callTarget = '';
    let callMethod = '';
    /** @type {any[]} */
    let callArgs = NO_ARGS;
    /**
     * The executor of every call with no deadline: one function, not a closure
     * a call. A throw in it rejects the promise.
     *
     * @param {(value: any) => void} resolve @param {(error: Error) => void} reject
     */
    const sendNow = (resolve, reject)=>{
        const args = callArgs;
        // Not kept past the send: the arguments are the caller's.
        callArgs = NO_ARGS;
        sendCall(callId, callTarget, callMethod, args, resolve, reject, Infinity, Infinity);
    };

    /**
     * A value call with a deadline (`call`): its timer fails it as not sent or
     * not answered, whichever its time finds.
     *
     * @param {number} id @param {string} target @param {string} method @param {any[]} args
     * @param {number} timeoutMs
     * @returns {Promise<any>}
     */
    const timedCall = (id, target, method, args, timeoutMs)=>{
        let until;
        try
        {
            until = deadlineOf(timeoutMs);
        }
        catch (e){
            return Promise.reject(e);
        }
        return new Promise((resolve, reject)=>{
            /** @type {number} */
            let ticket;
            try
            {
                ticket = sendCall(id, target, method, args, resolve, reject, until, timeoutMs);
            }
            catch (e){
                reject(e);
                return;
            }
            const takeBack = ticket;
            const what = `${target}.${method}`;
            const call = waiting.get(id);
            if (call === undefined)
            {
                // Its time ran out before it began: `expire` failed it.
                return;
            }
            timers.arm(id, until, ()=>{
                if (call === undefined || waiting.get(id) !== call)
                {
                    return;
                }
                // An answer already in the ring, not pumped yet: take it.
                pump();
                if (waiting.get(id) !== call)
                {
                    return;
                }
                waiting.delete(id);
                if (takeUnsent(takeBack))
                {
                    reject(notSent(what, timeoutMs));
                    return;
                }
                late.add(id);
                reject(new LinkNotAnswered(what, timeoutMs));
            });
        });
    };

    /** `serve`'s turns, until the side is closed, then the other side's last word. */
    const serveLoop = async()=>{
        while (state.serving)
        {
            // Read before the pump looks: whatever comes after it is a change past this.
            const seen = bell.seen();
            const handled = pump();
            // Closed here, or by the other side: it writes nothing more.
            if (!state.serving || inbound.closed())
            {
                break;
            }
            // A side that asked one thing asks the next straight after; the page's own
            // thread does not look for it. As long as this side's waits learnt to (or its
            // `spinMs`): calls spaced past the look teach it to look less, and a side idle
            // most of the time spends no core on looks that find nothing.
            if (handled > 0 && mayBlock() && sleep(seen, SPIN_MS, look()) !== 'timed-out')
            {
                continue;
            }
            // Records waiting for room: said before the next turn's try to
            // send them, so that room freed after that try rings the bell.
            if (unsent.length > 0 && !wantingRoom)
            {
                wantingRoom = true;
                outbound.wantRoom(true);
                continue;
            }
            // One wait on one word: what the other side sends, room it frees
            // for records still to send, and a record a call left unsent here
            // all ring this side's bell, so no wait is left behind for another.
            // A close ends it at once.
            await sleepAsync(seen);
        }
        // Closed here: the close read the last word and let go of the memory.
        if (!state.let)
        {
            lastRead();
        }
    };
    /**
     * What the other side wrote before it was closed is still its word - for an
     * opening that may still read it: a thread that closed its side and then parted,
     * or was said gone, has no call left to answer.
     */
    const lastRead = ()=>{
        try
        {
            guard.check();
        }
        catch (e){
            if (e instanceof Fenced)
            {
                return;
            }
            throw e;
        }
        pump();
    };

    // Every call that reads or writes this side's rings and slots, inside its
    // end (`openEnd`): a thread said gone, or a side taken over, is refused
    // before its first store, and a takeover waits for a call under way.
    /** @param {boolean} block */
    const flush = block=>{
        enterSide();
        try
        {
            flushIn(block);
        }
        finally
        {
            leaveSide();
        }
    };
    /**
     * @param {number} kind @param {number} first @param {number} second @param {unknown} value
     * @param {number} [until] @param {(() => void) | null} [expire]
     * @param {((error?: unknown) => void) | null} [settle] @param {FixedPart | null} [fixed]
     */
    const sendRecord = (kind, first, second, value, until, expire, settle, fixed)=>{
        enterSide();
        try
        {
            return sendRecordIn(kind, first, second, value, until, expire, settle, fixed);
        }
        finally
        {
            leaveSide();
        }
    };
    /** @param {unknown} [failure] @param {number} [length] */
    const answerWords = (failure, length)=>{
        enterSide();
        try
        {
            answerWordsIn(failure, length);
        }
        finally
        {
            leaveSide();
        }
    };
    const takeWords = ()=>{
        enterSide();
        try
        {
            return takeWordsIn();
        }
        finally
        {
            leaveSide();
        }
    };
    const pump = ()=>{
        // A side that let go of the link's memory reads none of it again.
        if (state.let)
        {
            return 0;
        }
        enterSide();
        try
        {
            return pumpIn();
        }
        finally
        {
            leaveSide();
        }
    };
    /** @param {number} slot @param {number} length @param {number} owner */
    const sendInPlace = (slot, length, owner)=>{
        enterSide();
        try
        {
            return sendInPlaceIn(slot, length, owner);
        }
        finally
        {
            leaveSide();
        }
    };
    /**
     * `askBytes`'s request written into the next slot and sent: inside the side once
     * where the slot is free. Where it is not, the wait for it handles calls, which may
     * say this thread gone, so the send enters the side anew and its fence is looked
     * at again, as `callBytes` does. The call's number; its slot is `slotOf` it.
     *
     * @param {ArrayLike<number>} request @param {number} until @param {number} timeoutMs
     */
    const sendRequest = (request, until, timeoutMs)=>{
        const free = owners[slotOf(callsSent)] === FREE;
        let slot;
        enterSide();
        try
        {
            slot = writeRequestIn(request, 'a call in place', until, timeoutMs);
            if (free)
            {
                return sendInPlaceIn(slot, requestLength, WAITED);
            }
        }
        finally
        {
            leaveSide();
        }
        return sendInPlace(slot, requestLength, WAITED);
    };
    /**
     * @param {ArrayLike<number>} request @param {string} what
     * @param {number} [until] @param {number} [timeoutMs]
     */
    const writeRequest = (request, what, until, timeoutMs)=>{
        enterSide();
        try
        {
            return writeRequestIn(request, what, until, timeoutMs);
        }
        finally
        {
            leaveSide();
        }
    };

    /**
     * `idle`'s look before its wait, made after the bell's count is taken, so what comes
     * after it rings past that count: whether the pump handled something or `ready`
     * holds, and no wait is to be made. Apart from the count, which is any word - it reads
     * negative past 2^31 rings.
     *
     * @param {(() => boolean) | undefined} ready
     */
    const handledNow = ready=>pump() > 0 || ready?.() === true;
    /** The answer `readInPlace` reads: its type and the slot's view, set just before. */
    let readPart = /** @type {FixedPart} */ (schemaOf('>void').answer);
    let answerView = /** @type {DataView} */ (new DataView(new ArrayBuffer(0)));
    /** A method's answer read in its slot. @param {Uint8Array} bytes */
    const readInPlace = bytes=>readFixed(readPart, answerView, 0, bytes.length);
    /**
     * `ask` of a method of a fixed schema, in place: its arguments written into the next
     * slot as its types say, its name's number and the records sent before it beside them,
     * and its answer read there - no record, no value made. Where the slot is not free, or
     * records wait to go before it (the order of value calls is theirs), it goes as a
     * record: `NOT_IN_PLACE`.
     *
     * @param {string} target @param {string} method @param {any[]} args
     * @param {number} timeoutMs @param {FixedSchema} fixed
     */
    const askInPlace = (target, method, args, timeoutMs, fixed)=>{
        if (unsent.length > 0 || owners[slotOf(callsSent)] !== FREE || closed())
        {
            return NOT_IN_PLACE;
        }
        const started = performance.now();
        const until = deadlineOf(timeoutMs);
        // Sent as a record before the call, the first time: what it sends meanwhile may
        // take the slot, or leave records waiting.
        const number = nameOf(target, method);
        /** @type {number} */
        let n;
        const slot = slotOf(callsSent);
        enterSide();
        try
        {
            if (unsent.length > 0 || owners[slot] !== FREE)
            {
                return NOT_IN_PLACE;
            }
            putFixed(fixed.args, args, mySlots[slot].requestView, 0);
            n = sendInPlaceIn(slot, fixed.args.bytes, WAITED, number + 1);
            counts.inPlace++;
        }
        finally
        {
            leaveSide();
        }
        if (!callIn(n))
        {
            try
            {
                waitFor(0, until, target, timeoutMs, n, false, method);
            }
            catch (e){
                // A side that ended meanwhile owns no slot any more.
                if (!state.ended)
                {
                    // Its answer, if one comes, goes to nobody.
                    owners[slot] = LATER;
                    later++;
                    laterReads[slot] = ()=>undefined;
                    laterResolves[slot] = laterRejects[slot] = ()=>{};
                }
                throw e;
            }
        }
        readPart = fixed.answer;
        answerView = mySlots[slot].answerView;
        const value = finish(slot, n, readInPlace, target, method);
        note(target, method, performance.now() - started);
        return value;
    };
    const self = {
        bell,
        pump,

        /**
         * Pumps what is there and, where nothing was handled and `ready` (asked after
         * the pump) does not hold, waits on this side's bell until something comes or
         * `timeoutMs` passes: from the count taken before the pump, so nothing sent
         * after it is missed. `'handled'` where it made no wait, else how the wait
         * ended; a side closed or let go of waits for nothing (`'closed'`). Where the
         * thread may block, serving meanwhile.
         *
         * @param {number} [timeoutMs] @param {() => boolean} [ready]
         * @returns {'handled' | WaitEnd}
         */
        idle(timeoutMs = Infinity, ready = undefined){
            if (state.let)
            {
                return 'closed';
            }
            const seen = bell.seen();
            if (handledNow(ready))
            {
                return 'handled';
            }
            if (closed())
            {
                return 'closed';
            }
            const how = sleep(seen, timeoutMs, look());
            return state.closed ? 'closed' : how;
        },

        /**
         * `idle` on the event loop: its wait the bell's `waitAsync`.
         *
         * @param {number} [timeoutMs] @param {() => boolean} [ready]
         * @returns {Promise<'handled' | WaitEnd>}
         */
        idleAsync(timeoutMs = Infinity, ready = undefined){
            try
            {
                if (state.let)
                {
                    return ENDED_CLOSED;
                }
                const seen = bell.seen();
                return handledNow(ready) ? HANDLED : closed() ? ENDED_CLOSED
                    : sleepAsync(seen, timeoutMs);
            }
            catch (e){
                return Promise.reject(e);
            }
        },

        /**
         * Calls the other side and hands back a promise of its answer, which
         * `pump` - or `serve` - settles. `timeoutMs` is the call's in all:
         * its wait for room to send, its send, and its wait for the answer.
         * One whose time runs out before any of it went is `LinkNotSent`;
         * one that went and was not answered in time fails as not answered,
         * its answer read by nobody, and the other side may still run it.
         *
         * @param {string} target @param {string} method @param {any[]} [args]
         * @param {number} [timeoutMs]
         * @returns {Promise<any>}
         */
        call(target, method, args = [], timeoutMs = Infinity){
            // A zombie's call refused before anything of it is kept or counted; one
            // after the side let go of the link's memory, as closed, reading none of it.
            try
            {
                checkOpen(target, method);
            }
            catch (e){
                return Promise.reject(e);
            }
            /** @type {number} */
            let id;
            try
            {
                id = takeId(target, method);
            }
            catch (e){
                return Promise.reject(e);
            }
            note(target, method, 0);
            // A call with no deadline makes no timer, nor what one needs: a
            // throw in the executor rejects the promise.
            if (timeoutMs === Infinity)
            {
                callId = id;
                callTarget = target;
                callMethod = method;
                callArgs = args;
                return new Promise(sendNow);
            }
            return timedCall(id, target, method, args, timeoutMs);
        },

        /**
         * Calls the other side with no answer: its handler runs, in order with this side's
         * calls, and what it throws is the other side's (`onTellFailure`). No waiting
         * record is kept, so no count refuses it: where the ring has no room it waits -
         * blocking where the thread may block, serving meanwhile, and else kept for the
         * next pump, as a call's send is. A link closed throws `LinkClosed`.
         *
         * @param {string} target @param {string} method @param {any[]} [args]
         */
        tell(target, method, args = []){
            checkOpen(target, method);
            sendTell(target, method, args, null);
        },

        /**
         * A burst of calls told of one method, one for each list of arguments, gone as one
         * record: each as `tell` makes it - run in order, in order with this side's other
         * calls, never refused, its failure handed on alone - but encoded, sent, taken and
         * read once for all, which a tell of each pays every time. A list that is not an
         * array (of the schema's length, for a method of a fixed schema) is a `TypeError`,
         * nothing sent.
         *
         * @param {string} target @param {string} method @param {any[][]} lists
         */
        tellEach(target, method, lists){
            checkOpen(target, method);
            const fixed = fixedOf(target, method);
            if (!Array.isArray(lists) || !lists.every(list=>Array.isArray(list)
                && (fixed === null || list.length === fixed.args.codes.length)))
            {
                throw new TypeError(`link: ${callName(target, method)} told each of lists that`
                    + ` are not ${fixed === null ? 'arrays' : `its schema's ${fixed.args.codes
                        .length} arguments`}`);
            }
            if (lists.length > 0)
            {
                sendTell(target, method, lists, null, lists.length);
            }
        },

        /**
         * `tell` that never blocks: a promise settled once the call is all in the ring -
         * at once where there was room, else as the other side frees it - or failed with
         * `LinkClosed` where the link closes first. What a sender that must not stop
         * awaits for room, as a blocking `tell` waits.
         *
         * @param {string} target @param {string} method @param {any[]} [args]
         * @returns {Promise<void>}
         */
        tellAsync(target, method, args = []){
            return new Promise((resolve, reject)=>{
                checkOpen(target, method);
                if (sendTell(target, method, args, e=>(e === undefined ? resolve() : reject(e)))
                    < 0)
                {
                    resolve();
                }
            });
        },

        /** The last failure of a handler of a call told, null for none. */
        get lastTellFailure(){
            return lastTellFailure;
        },

        /**
         * Calls the other side and blocks this thread until it answers,
         * handling every call it is sent meanwhile. Only where the thread
         * may block.
         *
         * @param {string} target @param {string} method @param {any[]} [args]
         * @param {number} [timeoutMs]  in all; past it the call throws
         * @returns {any}
         */
        ask(target, method, args = [], timeoutMs = Infinity){
            checkOpen(target, method);
            // Made by what this side handles while it waits for room to send
            // a record: this one would go out only after that one, which is
            // after this wait. Refused before it is sent, so the other side
            // never runs a call its caller was told failed.
            if (flushing)
            {
                throw new Error(`link: ${target}.${method}: asked while this side waits to send`
                    + ' a record before it, which it cannot send until this is answered');
            }
            const fixed = fixedOf(target, method);
            if (fixed !== null && fixed.args.bytes <= size * 4 && fixed.answer.bytes <= size * 4)
            {
                const answered = askInPlace(target, method, args, timeoutMs, fixed);
                if (answered !== NOT_IN_PLACE)
                {
                    return answered;
                }
            }
            const id = takeId(target, method);
            const started = performance.now();
            const until = deadlineOf(timeoutMs);
            /** @type {{ value?: any, error?: Error }} */
            const got = {};
            const ticket = sendCall(id, target, method, args, value=>{
                got.value = value;
            }, error=>{
                got.error = error;
            }, until, timeoutMs);
            try
            {
                waitFor(id, until, target, timeoutMs, 0, false, method);
            }
            catch (e){
                // Its time ran out with the record still waiting behind others: not sent.
                if (takeUnsent(ticket))
                {
                    waiting.delete(id);
                    throw notSent(`${target}.${method}`, timeoutMs);
                }
                // It went, and nobody waits for it now: its answer may still come.
                if (waiting.delete(id))
                {
                    late.add(id);
                }
                throw e;
            }
            note(target, method, performance.now() - started);
            if (got.error !== undefined)
            {
                throw got.error;
            }
            return got.value;
        },

        /**
         * Answers the other side for as long as the link is open, on the
         * event loop: the side that must never block. Resolves once `close`
         * is called, or the other side closes the link.
         */
        async serve(){
            if (state.closed)
            {
                return;
            }
            // One loop owns the side's turns.
            if (state.looping)
            {
                throw new Error('link: served already');
            }
            state.serving = true;
            state.looping = true;
            try
            {
                await serveLoop();
            }
            finally
            {
                state.looping = false;
                // A serve that failed ends the link for both sides, as one the other side ended.
                stop();
                endOnce();
            }
        },

        /**
         * Calls the other side in place and blocks until it answers, handling
         * every call it is sent meanwhile: what `read` makes of the answer,
         * read where it lies (valid only inside `read`). The request's bytes
         * are copied into the link's memory. Only where the thread may block.
         *
         * @template T
         * @param {ArrayLike<number>} request @param {(answer: Uint8Array) => T} read
         * @param {number} [timeoutMs]
         * @returns {T}
         */
        askBytes(request, read, timeoutMs = Infinity){
            // Its time is the call's in all: the wait for a slot, then for the answer.
            const until = deadlineOf(timeoutMs);
            const n = sendRequest(request, until, timeoutMs);
            const slot = slotOf(n);
            if (!callIn(n))
            {
                try
                {
                    waitFor(0, until, 'a call in place', timeoutMs, n);
                }
                catch (e){
                    // A side that ended meanwhile owns no slot any more.
                    if (state.ended)
                    {
                        throw e;
                    }
                    // Its answer, if one comes, goes to nobody.
                    owners[slot] = LATER;
                    later++;
                    laterReads[slot] = ()=>undefined;
                    laterResolves[slot] = laterRejects[slot] = ()=>{};
                    throw e;
                }
            }
            return finish(slot, n, read);
        },

        /**
         * Calls the other side in place and hands back a promise of what
         * `read` makes of the answer, which `pump` - or `serve` - settles.
         * With every slot out, a thread that may block waits for one; one
         * that may not is refused. `timeoutMs` is the call's in all: a call
         * whose time runs out waiting for a slot is `LinkNotSent`; one that
         * went and was not answered in time fails as not answered, its
         * answer read by nobody.
         *
         * @template T
         * @param {ArrayLike<number>} request @param {(answer: Uint8Array) => T} read
         * @param {number} [timeoutMs]
         * @returns {Promise<T>}
         */
        callBytes(request, read, timeoutMs = Infinity){
            try
            {
                const until = deadlineOf(timeoutMs);
                const slot = writeRequest(request, 'a call in place', until, timeoutMs);
                const length = requestLength;
                // What may refuse the send - the fence (a read run while the slot was
                // waited for may have said this thread gone), the slot not its own -
                // refuses before the call holds anything on the slot.
                enterSide();
                try
                {
                    ownSlot(slot);
                    // No closure of its own: the promise and its two settlers are all
                    // a call in place makes (`takeSettlers`).
                    const answered = new Promise(takeSettlers);
                    const { resolve, reject } = settlers;
                    settlers.resolve = settlers.reject = noSettle;
                    laterReads[slot] = read;
                    laterResolves[slot] = resolve;
                    laterRejects[slot] = reject;
                    later++;
                    // Its time is armed before it is sent: the send runs afterSend,
                    // which may end the side or have the answer read and the slot
                    // taken by the next call - each of which clears this timer
                    // (`ended`, `settleLater`) rather than leave it on the slot.
                    if (timeoutMs !== Infinity)
                    {
                        armLater(slot, until, timeoutMs, reject);
                    }
                    sendInPlaceIn(slot, length, LATER);
                    return answered;
                }
                finally
                {
                    leaveSide();
                }
            }
            catch (e){
                return Promise.reject(e);
            }
        },

        /** This side's next word call's request words: written before `sendWords`. */
        get request(){
            return requestWords;
        },
        /** The word call's answer words, once `answered` says it came: read before the next call. */
        get answer(){
            return mySlots[slotOf(wordsNumber)].answer;
        },

        /**
         * Sends this side's word call, its words written into `request`, and
         * does not wait: `answered` says when it is answered, `waitWords`
         * waits. One at a time: another before this one's answer is taken throws.
         */
        sendWords(){
            if (wordsOut || wordsSending)
            {
                throw new Error('link: a word call while another is out');
            }
            enterSide();
            sendingWords.set(requestWords);
            wordsSending = true;
            try
            {
                const slot = claim('a word call');
                mySlots[slot].request.set(sendingWords);
                wordsNumber = sendInPlace(slot, size * 4, WORD_CALL);
                wordsOut = true;
            }
            finally
            {
                wordsSending = false;
                leaveSide();
            }
        },

        /**
         * Whether the word call sent is answered, its answer in `answer`:
         * taken once it is, and the next may be sent. Throws its failure
         * where its handler threw.
         */
        answered(){
            if (!wordsOut || !callIn(wordsNumber))
            {
                return false;
            }
            wordsOut = false;
            finish(slotOf(wordsNumber), wordsNumber, NO_READ);
            return true;
        },

        /**
         * Blocks until the word call sent is answered, handling everything the
         * other side sends meanwhile, and takes its answer (`answered`).
         *
         * @param {number} [timeoutMs]
         */
        waitWords(timeoutMs = Infinity){
            if (!wordsOut)
            {
                throw new Error('link: no word call out to wait for');
            }
            if (!callIn(wordsNumber))
            {
                waitFor(0, deadlineOf(timeoutMs), 'a word call', timeoutMs, wordsNumber);
            }
            self.answered();
        },

        /** Where this side writes its answer to the call taken before `answerWords`. */
        get reply(){
            return theirSlots[slotOf(callsTaken)].answer;
        },

        /**
         * The other side's next call in place, for a side with no handler of
         * them: its request's words once one waits and this side has not taken
         * it, or null. Answered by `answerWords`.
         *
         * @returns {Int32Array | null}
         */
        takeWords,
        answerWords,

        /**
         * What this side sent, woke and slept (`counts`), how often `afterSend` threw,
         * the most it held unsent for a reader that did not read (bytes) and the
         * most calls it had waiting for an answer, the calls it refused for being
         * past either bound (`LinkNotSent`); the values it lent through the stash and
         * their bytes, written once, and the bytes it copied into its ring, copied out
         * again on the other side; the rooms its handlers keep; the ids held by calls whose
         * caller stopped waiting while their answer may still come; the asks of methods of a
         * fixed schema it made in place; the calls told it did not run, made for its side's
         * opening before (`staleTells`); the failures of its handlers
         * of calls told (`tell`); and what it asked with values, the most waited on first.
         *
         * @returns {{ sent: number, woke: number, slept: number, afterSendFailures: number,
         *     unsentBytesPeak: number, waitingPeak: number, refused: number, lent: number,
         *     lentBytes: number, copiedBytes: number, kept: number, lateIds: number,
         *     tellFailures: number, inPlace: number, staleTells: number,
         *     calls: number,
         *     waitedMs: number,
         *     asked: { name: string, count: number, waitedMs: number }[] }}
         */
        figures(){
            const rows = [...askedOf].flatMap(([target, ofTarget])=>[...ofTarget]
                .map(([method, entry])=>({ name: callName(target, method), ...entry })))
                .sort((x, y)=>y.waitedMs - x.waitedMs || y.count - x.count);
            return {
                ...counts,
                copiedBytes: place.copied,
                kept: [...held.values()].filter(was=>was === KEPT).length,
                lateIds: late.size,
                calls: rows.reduce((sum, row)=>sum + row.count, 0),
                waitedMs: rows.reduce((sum, row)=>sum + row.waitedMs, 0),
                asked: rows.slice(0, 16),
            };
        },

        /**
         * Keeps the room of `view`, bytes lent this side's handler was handed, past the
         * handler's end, until `giveBack`: true; false where the bytes are the handler's
         * own (a copy). Its room given back already, it throws.
         *
         * @param {ArrayBufferView} view
         */
        keep(view){
            const lend = lendsOf.get(view);
            if (lend === undefined)
            {
                return false;
            }
            if (!held.has(lend))
            {
                throw new Error('link: a view kept whose room was given back already');
            }
            held.set(lend, KEPT);
            return true;
        },

        /**
         * Gives back the room of `view`, kept (`keep`), or a room `buffer` handed out and
         * not sent: true; false where the bytes are the handler's own. One not kept throws.
         *
         * @param {ArrayBufferView} view
         */
        giveBack(view){
            const lend = lendsOf.get(view);
            if (lend === undefined)
            {
                return lender.dropRoom(view);
            }
            if (held.get(lend) !== KEPT && !state.let)
            {
                throw new Error('link: a view given back that is not kept');
            }
            giveBackLend(lend);
            return true;
        },

        /**
         * `length` bytes of the stash the other side reads, for bytes this side writes
         * there and sends in place of its own: sent in a call or a tell (once), they cross
         * with no copy and are the other side's from then, written no more. Not sent, the
         * room is this side's until `giveBack`, or its close. Null where the stash has no
         * room now: the caller writes its own bytes, whose send waits for room. A link
         * closed throws `LinkClosed`.
         *
         * @param {number} length  the stash's bytes at most
         * @returns {Uint8Array | null}
         */
        buffer(length){
            if (state.let)
            {
                throw new LinkClosed('a buffer');
            }
            guard.check();
            return lender.takeRoom(length);
        },

        /** Whether either side closed the link. */
        closed,

        /**
         * Stops `serve`, and fails every call still waiting for an answer -
         * once what the other side wrote last is read, where a serve runs.
         * A call made after this fails at once, and so does one the other side
         * makes or waits on: the link is closed for both. Once it returns,
         * nothing of this side reads or writes the link's memory - the serve's
         * wait ended, an answer settled later dropped - so its owner may give
         * the range back.
         */
        close(){
            // A side waiting for room to write to this one, or for its answer,
            // ends now rather than at its own time; a serve running has its wait
            // ended and the other side's last word read here, not on a later turn,
            // and ends the side as it leaves. Made inside a pump of this side (a
            // handler that closes its own link), only marked: the pump finishes it as
            // it leaves, the one access after this returns.
            stop();
            if (inside > 0)
            {
                state.closeLater = true;
                return;
            }
            finishClose();
        },

        /**
         * Null where this side touches the link's memory no more (closed and let go
         * of, or ended), else a promise settled once it does: after a close made
         * inside its own pump, once that pump has left. An owner gives the range back
         * then.
         *
         * @returns {Promise<void> | null}
         */
        whenReleased(){
            if (state.let)
            {
                return null;
            }
            released.promise ??= new Promise(resolve=>{
                released.settle = resolve;
            });
            return released.promise;
        },
    };
    const withdraw = serveHere(end.in.control, pump);
    // Its first record: the other side forgets what was its opening's before. Refused
    // (the fence, the link closed), the opening holds neither its end nor the server.
    try
    {
        sendRecord(RESET, opening, callsSent, undefined);
    }
    catch (e){
        withdraw();
        letGo();
        throw e;
    }
    return self;
}

/** @typedef {ReturnType<typeof openLink>} Link */
/** A name the other side sent: a target, a method, and its fixed schema if it has one. @typedef {[string, string, FixedSchema?]} Named */
/** @typedef {import('./bell.js').WaitEnd} WaitEnd */
/** @typedef {import('./bell.js').WaitQuit} WaitQuit */
