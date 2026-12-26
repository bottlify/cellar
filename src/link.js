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

import { listen, observe, stopListening } from './wake.js';
import { SERVE_MS, SPIN_MS, checkBound, createDoorbell, createTimers, deadlineOf, doorbellBytes,
    mayBlock, serveHere, servedHere, serverLook, turnThen } from './bell.js';
import { WrongLayout, alignUp, bufferReaching, bytesOf, drawNumber, isBufferOf, numberOf, placeIn,
    reaches } from './bytes.js';
import { createLendingMemory, lendingBytes, lendingMemoryAt, openBorrower, openLender }
    from './lending.js';
import { decodeValue, encodeInto, encodeValue, setOwn, unlend } from './codec.js';
import { isShared, newBuffer } from './memory64.js';
import { sameRun } from './same-memory.js';
import { createSpares } from './spares.js';
import { Fenced, openEnd } from './identity.js';
import { HEAD_BYTES, RingClosed, createRingMemory, openRing, ringBytes, ringMemoryAt }
    from './ring.js';
import { byNumber } from './by-number.js';
import { createQueue } from './queue.js';
import { readText, readUnits, writeText, writeUnits } from './text.js';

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

/**
 * A call not answered yet: what settles it, called as its methods (`call.resolve(value)`),
 * and its target and method for an error; a blocking `ask`'s keeps its answer in itself.
 *
 * @typedef {{ resolve: (this: WaitingCall, value: any) => void,
 *     reject: (this: WaitingCall, error: Error) => void, target: string, method: string,
 *     value?: any, error?: Error, id?: number, timeoutMs?: number, ticket?: number,
 *     again?: boolean }} WaitingCall
 *     `id` and `timeoutMs` of one with a deadline, for its record that waits past it
 *     (`expireCall`); `again` where the record serves another call once this one is answered
 */
/**
 * How a blocking `ask` is settled: into its call, which it reads once its wait ends.
 * One function for every ask, not two closures and their context a call.
 *
 * @this {WaitingCall} @param {any} value
 */
function askAnswered(value){
    this.value = value;
}
/** @this {WaitingCall} @param {Error} error */
function askFailed(error){
    this.error = error;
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
 * before the first call of it; a failure too long to cross whole goes cut
 * (`FAILURE_CUT`).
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
/**
 * A record longer than the other side gathers one in, placed in a range of the sending
 * side's arena (`openLink`'s `arena`) and named: this kind's byte, then where the record
 * lies in the link's memory and its bytes, two floats. The record there is as it would
 * be in the ring, read where it lies, after the range's word the reader marks it read by
 * (`PLACED_HEAD` bytes): the side that placed it gives the range back once it is.
 */
const PLACED = 6;
const PLACED_RECORD = 17;
const PLACED_HEAD = 8;
/** A record that did not read, kept with its error where it is taken. */
const UNREADABLE = -1;
/** A record taken that a pump of named methods ran ahead of those before it (`leave`). */
const RUN_AHEAD = -2;
/** Why a wait for an answer ended with none (`waitFailure`). */
const CLOSED_WAIT = 0;
const UNSERVED_WAIT = 1;
const TIMED_WAIT = 2;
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
 * The words of a link's calls in place, each on the cache line of the threads that
 * write it, so a side's store takes from the other's core only the lines a call
 * passes between them. The head, written once: its layout, the words of a slot's
 * request, its slots, the openings made (each the epoch its names and ids are of),
 * and whether each side ever called a method in place (the other side looks at its
 * slots only then, or with a handler of words), a word a side, read at every pump.
 */
const LAYOUT = 0;
const WORDS = 1;
const SLOTS = 2;
const OPENINGS = 3;
const CALLS_METHODS_AT = 4;
/** The bytes of each side's place to gather a record that came in parts in (`gather`). */
const GATHER = 6;
/**
 * Whether the link's bells are its own, in its range (`OWN_BELLS`), and so where its
 * place says (`linkMemoryAt`): a link handed a bell waits on a word the place does not name.
 */
const BELLS = 7;
const OWN_BELLS = 1;
/**
 * Each side's number, two words a side, side a's first (`drawNumber`): what a wait of
 * this thread on that side finds its server here by (`serveHere`), whatever views of the
 * link the two hold.
 */
const NUMBERS = 8;
/**
 * Side `side`'s number in a link's words (`NUMBERS`), as the text its in-thread server is
 * found by (`serveHere`).
 *
 * @param {Int32Array} words @param {number} side
 */
export const sideNumber = (words, side)=>String(numberOf(words, NUMBERS + 2 * side));
/** The words of a line, the head's and each part's after it. */
const LINE_WORDS = 16;
const HEAD_WORDS = LINE_WORDS;
/** A word that no zeroed or foreign memory holds: "LNK" and the layout's version. */
const LINK_LAYOUT = 0x4c4e4b0a;
/**
 * A side's calls in place, from a line of their own: the calls it made and those
 * the other side answered, counts that wrap at 2^32; then its slots, call `n` in
 * slot `n` modulo their count. A slot: whether its answer is a failure (then sent as
 * a value before the answer's count), the bytes of the request and of the
 * answer, the method it calls (its name's number and 1, 0 for a call of words),
 * and the records its side sent before it, which the other side handles first;
 * then the request's words and the answer's. A call of a few words and its answer
 * lie on the one line, the counts' (`words: 4`, one slot).
 *
 * Then a line only the side writes: who holds it and whether it is inside a call
 * (`openEnd`, its every pump and send), and the records it took off the ring it
 * reads, kept across its openings (each record it takes).
 */
const ASKED = 0;
const ANSWERED = 1;
const CALLS_HEAD = 2;
const OWNER = 0;
const TAKEN = 2;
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
 * integers signed and not, a 64-bit float, for an argument a string, and for an answer
 * `void` (undefined).
 *
 * A string is the codec's: its UTF-8 bytes after their count, or, holding a surrogate
 * with no partner, which UTF-8 cannot say, its UTF-16 units - the count a word, its low
 * bit set for units. An argument only: an answer's room is the slot's or the record's
 * before the handler made it.
 */
const I32 = 0;
const U32 = 1;
const F64 = 2;
const VOID = 3;
const TEXT = 4;
const TYPE_CODES = new Map([['i32', I32], ['u32', U32], ['f64', F64], ['void', VOID],
    ['string', TEXT]]);
/** Each type's bytes, a string's its count's word: the rest is as long as it is. */
const TYPE_BYTES = [4, 4, 8, 0, 4];
/**
 * The values a method's record carries, as their types say: its arguments (a list of
 * `codes.length`), or its answer (`single`, one value, none for `void`), `bytes` long
 * and the bytes of its `texts` strings.
 *
 * @typedef {{ codes: number[], bytes: number, texts: number, single: boolean }} FixedPart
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
                + ' (i32, u32, f64, string for an argument, and void for an answer)');
        }
        return found;
    };
    const codes = args === '' ? [] : args.split(',').map(code);
    const answerCode = code(answer);
    if (answerCode === TEXT)
    {
        throw new TypeError(`link: a method's schema ${signature} answers a string: a string is`
            + ' a type of an argument, whose room is known before the call goes');
    }
    if (more !== undefined || codes.includes(VOID) || codes.length > 64)
    {
        throw new TypeError(`link: a method's schema ${signature}`);
    }
    const schema = { signature, args: { codes, bytes: codes.reduce((sum, c)=>sum + TYPE_BYTES[c],
        0), texts: codes.filter(c=>c === TEXT).length, single: false },
    answer: { codes: answerCode === VOID ? [] : [answerCode], bytes: TYPE_BYTES[answerCode],
        texts: 0, single: true } };
    schemas.set(signature, schema);
    return schema;
};
/**
 * Whether `value` is one of type `code` exactly, so it comes back the same: an integer of
 * the type's range (not -0), any number for a float, any string for a string.
 *
 * @param {number} code @param {unknown} value
 */
const isOf = (code, value)=>(code === F64 ? typeof value === 'number'
    : code === I32 ? Object.is(/** @type {number} */ (value) | 0, value)
        : code === U32 ? Object.is(/** @type {number} */ (value) >>> 0, value)
            : typeof value === 'string');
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
 * The most bytes `value` - a part's arguments, or with `count` that many lists of them -
 * takes as its types say: its numbers' and its strings' counts', and three bytes a
 * string's unit, the most UTF-8 or its units take. Without strings, the part's bytes.
 *
 * @param {FixedPart} part @param {any} value @param {number} [count]  0 for one list
 */
const fixedMost = (part, value, count = 0)=>{
    const lists = count === 0 ? 1 : count;
    let most = part.bytes * lists;
    if (part.texts === 0)
    {
        return most;
    }
    const codes = part.codes;
    for (let n = 0; n < lists; n++)
    {
        const list = count === 0 ? value : value?.[n];
        for (let k = 0; Array.isArray(list) && k < codes.length; k++)
        {
            most += codes[k] === TEXT && typeof list[k] === 'string' ? list[k].length * 3 : 0;
        }
    }
    return most;
};
/**
 * `value` - a part's arguments, or its one answer - written at `at` of `view` as its
 * types say, its strings no further than `end`; with `count`, `value` is a list of
 * `count` argument lists written one after another, as a burst of calls told carries
 * them. The bytes written. A value of another type, or a list of another length, is a
 * `TypeError`, nothing of it said written; a string past `end` (room given by
 * `fixedMost`, never) a `RangeError`.
 *
 * @param {FixedPart} part @param {any} value @param {DataView} view @param {number} at
 * @param {number} [count]  argument lists in `value`; 0 for one
 * @param {number} [end]
 */
const putFixed = (part, value, view, at, count = 0, end = view.byteLength)=>{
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
    const start = at;
    const bytes = part.texts === 0 ? null
        : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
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
            else if (codes[k] === TEXT)
            {
                at += putText(/** @type {Uint8Array} */ (bytes), view, at, one, end);
            }
            else
            {
                view.setInt32(at, one, true);
                at += 4;
            }
        }
    }
    return at - start;
};
/**
 * `text` written at `at` of `view` (`bytes` its bytes), no further than `end`: its count's
 * word, then its UTF-8 bytes, or its UTF-16 units where it holds a surrogate with no
 * partner. The bytes written.
 *
 * @param {Uint8Array} bytes @param {DataView} view @param {number} at @param {string} text
 * @param {number} end
 */
const putText = (bytes, view, at, text, end)=>{
    const written = writeText(bytes, at + 4, text, end, true);
    if (written >= 0)
    {
        view.setUint32(at, written * 2, true);
        return 4 + written;
    }
    const units = written === -1 ? writeUnits(bytes, at + 4, text, end) : -1;
    if (units < 0)
    {
        throw new RangeError(`link: a string of ${text.length} units past the room of its call`);
    }
    view.setUint32(at, text.length * 2 + 1, true);
    return 4 + units;
};
/** What a pump of words alone names. @type {Record<string, string[]>} */
const NO_METHODS = Object.freeze({});
/**
 * Whether each of `only`'s own is a list of names: walked in place, as a side may pump so at
 * each of its turns.
 *
 * @param {Record<string, unknown>} only
 */
const namesMethods = only=>{
    for (const target in only)
    {
        const list = Object.hasOwn(only, target) ? only[target] : NO_NAMES;
        if (!Array.isArray(list))
        {
            return false;
        }
        for (let k = 0; k < list.length; k++)
        {
            if (typeof list[k] !== 'string')
            {
                return false;
            }
        }
    }
    return true;
};
/** @type {string[]} */
const NO_NAMES = [];
/** @param {number} length @returns {any[]} */
const newList = length=>new Array(length);
const NO_BYTES = new Uint8Array(0);
/**
 * `handler` called with `args`: up to four each by itself, as a spread makes a list of its own in
 * JavaScriptCore at each call.
 *
 * @param {(...args: any[]) => any} handler @param {any[]} args
 */
const run = (handler, args)=>{
    switch (args.length)
    {
        case 0: return handler();
        case 1: return handler(args[0]);
        case 2: return handler(args[0], args[1]);
        case 3: return handler(args[0], args[1], args[2]);
        case 4: return handler(args[0], args[1], args[2], args[3]);
        default: return handler(...args);
    }
};
/** The longest list of arguments kept for the calls after, and the most of one length. */
const LIST_LONGEST = 16;
const LISTS_KEPT = 64;
/**
 * Lists of arguments, each used again once its call began: a handler is handed what is in one,
 * never the list. `listOf` a list of `length`, `letGo` one whose call began.
 */
const openLists = ()=>{
    /** @type {any[][][]} by length */
    const free = Array.from({ length: LIST_LONGEST + 1 }, ()=>[]);
    return {
        /** @param {number} length @returns {any[]} */
        listOf: length=>(length <= LIST_LONGEST ? free[length].pop() : undefined)
            ?? new Array(length),
        /** @param {unknown} list */
        letGo: list=>{
            if (Array.isArray(list) && list.length <= LIST_LONGEST
                && free[list.length].length < LISTS_KEPT)
            {
                // Nothing of a call kept past it.
                for (let k = 0; k < list.length; k++)
                {
                    list[k] = undefined;
                }
                free[list.length].push(list);
            }
        },
    };
};
/**
 * A part's values read at `at` of `view`, `length` bytes: its arguments, a list, or its
 * one answer; with `count`, `count` argument lists one after another, a list of them. A
 * length the schema does not say - or, with strings, that they do not fill - is refused.
 *
 * @param {FixedPart} part @param {DataView} view @param {number} at @param {number} length
 * @param {number} [count]  argument lists to read; 0 for one
 * @param {(length: number) => any[]} [listOf]  what makes each list
 */
const readFixed = (part, view, at, length, count = 0, listOf = newList)=>{
    const lists = count === 0 ? 1 : count;
    if (part.texts === 0 ? length !== part.bytes * lists : length < part.bytes * lists)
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
    const end = at + length;
    const bytes = part.texts === 0 ? null
        : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const all = count === 0 ? null : listOf(count);
    let values = null;
    for (let n = 0; n < lists; n++)
    {
        values = listOf(codes.length);
        for (let k = 0; k < codes.length; k++)
        {
            const code = codes[k];
            if (code === F64)
            {
                values[k] = view.getFloat64(at, true);
                at += 8;
            }
            else if (code === TEXT)
            {
                const word = view.getUint32(at, true);
                const units = (word & 1) !== 0;
                const counted = word >>> 1;
                const taken = units ? counted * 2 : counted;
                at += 4;
                if (taken > end - at)
                {
                    throw new Error(`link: a string of ${taken} bytes in a call of a fixed`
                        + ` schema of ${length}`);
                }
                values[k] = units ? readUnits(/** @type {Uint8Array} */ (bytes), at, counted, true)
                    : readText(/** @type {Uint8Array} */ (bytes), at, counted);
                at += taken;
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
    if (at !== end)
    {
        throw new Error(`link: a call of a fixed schema of ${length} bytes, its strings and`
            + ` numbers ${length - (end - at)}`);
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
/** Thrown inside a flush for a record given up whose sender was told: the flush goes on. */
const TOLD = Symbol('told');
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
/** How long a record that waits for room to lend in is waited with before it crosses copied. */
const LEND_WAIT_MS = 50;
/** What a value copied into its record takes there beside its bytes, at the most. */
const COPY_ROOM = 32;
/** An answer's word of a call not run (`NOT_RUN`): no value, the caller says why. */
const NOT_RUN_ANSWER = 3;
/** A slot's failed word of a call in place not run: no failure is sent before it. */
const NOT_RUN_IN_PLACE = 2;
/** One whose failure lies in the slot itself, as text: no record of it is on its way. */
const FAILED_HERE = 3;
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
 * A failure the other side threw whose record was longer than the link carries one (its
 * place to gather in, or its ring's longest): what of it fits - its name, its code and
 * the start of its message - and `length`, its record's bytes whole. A failure always
 * reaches its caller: one too long never leaves its call unanswered, its slot held, or
 * the side that answers it failing.
 */
export class LinkFailureCut extends Error {
    /**
     * @param {number} length @param {string} failureName @param {string | number | null} code
     * @param {string} message  as much of its message as fits
     */
    constructor(length, failureName, code, message){
        super(`link: a failure of ${length} bytes, longer than the link carries, cut:`
            + ` ${failureName}: ${message}`);
        this.name = 'LinkFailureCut';
        this.length = length;
        this.failureName = failureName;
        if (code !== null)
        {
            /** The failure's own code, where it had one: a caller tells failures apart by it. */
            this.code = code;
        }
    }
}
/**
 * A record refused at its sender, none of it sent: longer than the other side gathers one
 * in (`limit`, its place to gather in or its ring's longest), with no range of the side's
 * arena to place it in - no arena, or one that refused (its refusal the `cause`).
 * `length` is the record's bytes, all of them though its room was refused in the middle; the
 * encoder grows by twice into a range beside its last, so room for that alone may not do.
 * `exact` false, a bound below them: thousands of fields more did not end the record, and the
 * count was given up, or a string of a method's was not measured past the longest.
 */
export class LinkRecordRefused extends RangeError {
    /**
     * @param {number} length @param {boolean} exact @param {number} limit
     * @param {string} why @param {unknown} [cause]
     */
    constructor(length, exact, limit, why, cause){
        super(`link: a record of ${exact ? '' : 'more than '}${length} bytes, longer than the`
            + ` ${limit} the other side gathers one in (createLinkMemory's gather): ${why}`,
        cause === undefined ? undefined : { cause });
        this.name = 'LinkRecordRefused';
        this.length = length;
        this.exact = exact;
        this.limit = limit;
    }
}

/**
 * The failures a side met answering after its handlers settled, off any pump - answers
 * that could not be sent, calls told whose handlers failed with no `onTellFailure` - where
 * its next pump found more than one: each in `errors`, in the order met. One alone is
 * thrown as it is.
 */
export class LinkAnswersNotSent extends AggregateError {
    /** @param {unknown[]} errors */
    constructor(errors){
        super(errors, 'link: answers that could not be sent');
        this.name = 'LinkAnswersNotSent';
    }
}

/** An answer's word, or a word call's failure's, of a failure that goes cut (`LinkFailureCut`). */
const FAILURE_CUT = 4;
/**
 * A cut failure as it crosses: its length, name, code and message as far as they fit,
 * or its length alone where not even their empty forms do.
 *
 * @typedef {[number, string, string | number | null, string] | number} Cut
 */
/** The failure a cut that crossed stands for. @param {Cut} cut */
const failureCut = cut=>(typeof cut === 'number' ? new LinkFailureCut(cut, '', null, '')
    : new LinkFailureCut(cut[0], cut[1], cut[2], cut[3]));
/**
 * What of `failure` fits in a slot's `answer`, as text, written there: its bytes.
 *
 * @param {Int32Array} answer @param {unknown} failure
 */
const writeFailure = (answer, failure)=>{
    const { name, message } = failure instanceof Error ? failure
        : { name: 'Error', message: String(failure) };
    const text = new TextEncoder().encode(JSON.stringify([name, message]));
    const length = Math.min(text.length, answer.byteLength);
    new Uint8Array(answer.buffer, answer.byteOffset, length).set(text.subarray(0, length));
    return length;
};
/**
 * The failure `writeFailure` wrote in `length` bytes of `bytes`.
 *
 * @param {Uint8Array} bytes @param {number} length @returns {Error}
 */
const readFailure = (bytes, length)=>{
    const text = new TextDecoder().decode(bytes.slice(0, length));
    try
    {
        const [name, message] = JSON.parse(text);
        return Object.assign(new Error(message), { name });
    }
    catch {
        // Cut: as much of it as came.
        return new LinkFailureCut(length, '', null, text);
    }
};
/**
 * `text` cut to half, never inside a pair of UTF-16 units.
 *
 * @param {string} text
 */
const halfOf = text=>{
    const half = text.length >>> 1;
    return text.slice(0, (text.charCodeAt(half - 1) & 0xfc00) === 0xd800 ? half - 1 : half);
};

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
 * @property {import('./lending.js').LendingMemory} lendOut  {@internal} its stash out
 * @property {import('./lending.js').LendingMemory} lendIn  {@internal} its stash in
 * @property {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, bytes: number }}
 *     gatherIn  {@internal} where this side gathers a record of its inbound ring that came in
 *     parts
 */

/**
 * @typedef {{ capacity?: number, words?: number, slots?: number, stash?: number,
 *     gather?: number, bellA?: import('./bell.js').DoorbellMemory,
 *     bellB?: import('./bell.js').DoorbellMemory,
 *     memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }} LinkOptions
 *     capacity: each ring's bytes (`LINK_BYTES`); words: of a call in place's request, and of
 *     its answer (4); slots: such calls a side has out at once, a power of two (1); stash:
 *     each way's stash of bytes lent, a power of two from 4 KiB (`STASH_BYTES`); gather:
 *     each side's place to gather a record longer than its ring's longest in, the longest
 *     record past that a side sends (a ring's bytes by default); memory and at: where it
 *     is placed
 */

/**
 * A side's place to gather a record in, `gather` bytes or by default as many as a
 * ring of `capacity` holds, and the bytes it takes in the link's range.
 *
 * @param {number | undefined} gather @param {number} capacity
 */
const gatherOf = (gather, capacity)=>{
    const bytes = gather ?? ringBytes({ capacity }) - HEAD_BYTES;
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > 1 << 30)
    {
        throw new RangeError(`link: a place of ${gather} bytes to gather a record in`);
    }
    return { bytes, placed: alignUp(bytes, 64) };
};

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
 * `at`): its two rings, its two bells, its words of calls in place, its two stashes and
 * each side's place to gather a long record in.
 *
 * @param {LinkOptions} [options]
 */
export const linkBytes = ({ capacity = LINK_BYTES, words = 4, slots = 1,
    stash = STASH_BYTES, gather } = {})=>2 * ringBytes({ capacity }) + 2 * doorbellBytes()
    + Math.ceil(checkCalls(words, slots) / 64) * 64 + 2 * checkStash(stash)
    + 2 * gatherOf(gather, capacity).placed;

/**
 * Where each part of a link of `shape` lies in its range, from its start: its two
 * rings, its two bells, its words of calls in place, its two stashes and each side's
 * place to gather a long record in, one after another.
 *
 * @param {{ capacity: number, words: number, slots: number, stash: number,
 *     gather: number }} shape
 */
const partsOf = ({ capacity, words, slots, stash, gather })=>{
    const ring = ringBytes({ capacity });
    const block = 2 * ring + 2 * doorbellBytes();
    const wordBytes = checkCalls(words, slots);
    const blockBytes = Math.ceil(wordBytes / 64) * 64;
    const lent = checkStash(stash);
    const gatherAt = block + blockBytes + 2 * lent;
    return { ring, bellA: 2 * ring, bellB: 2 * ring + doorbellBytes(), block, wordBytes,
        blockBytes, lent, stashAt: block + blockBytes, gatherAt,
        gather: gatherOf(gather, capacity) };
};

/**
 * The two ends of the link made at byte `at` of `memory` with `shape`, as each of its
 * sides opens it: views of what lies there, nothing written - what a new link and one
 * opened by its place (`linkMemoryAt`) answer alike. Each side waits on its bell.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @param {Parameters<typeof partsOf>[0]} shape
 * @param {import('./bell.js').DoorbellMemory} forA @param {import('./bell.js').DoorbellMemory} forB
 * @returns {{ a: LinkEnd, b: LinkEnd }}
 */
const endsAt = (memory, at, shape, forA, forB)=>{
    const parts = partsOf(shape);
    // Each side waits on one word, its bell: the other side's records ring
    // it, and so does room the other side frees in the ring this side writes.
    const toA = { ...ringMemoryAt(memory, at), bell: forA, roomBell: forB };
    const toB = { ...ringMemoryAt(memory, at + parts.ring), bell: forB, roomBell: forA };
    const buffer = /** @type {SharedArrayBuffer} */ (bufferReaching(/** @type {any} */ (memory),
        at + parts.block + parts.wordBytes));
    const shared = new Int32Array(buffer, at + parts.block, parts.wordBytes / 4);
    const { stash } = shape;
    /** @param {number} k */
    const stashOf = k=>({ memory, at: at + parts.stashAt + k * parts.lent,
        slots: stashSlots(stash), stash });
    /** @param {number} k */
    const gatherIn = k=>({ memory, at: at + parts.gatherAt + k * parts.gather.placed,
        bytes: parts.gather.bytes });
    return { a: { out: toB, in: toA, words: shared, side: 0, memory, lendOut: stashOf(1),
        lendIn: stashOf(0), gatherIn: gatherIn(0) },
    b: { out: toA, in: toB, words: shared, side: 1, memory, lendOut: stashOf(0),
        lendIn: stashOf(1), gatherIn: gatherIn(1) } };
};

/**
 * The memory of a new link, as each of its two sides opens it: at byte `at` of
 * `memory` (a range of one shared memory, `linkBytes` long, as every primitive
 * is placed - its rings, its bells, its words, its stashes and its places to
 * gather in one after another), or of a buffer of its own, laid out the same: the memory a view
 * names by range. A side's doorbell is what it waits on; one handed in may be
 * shared with whatever else the same thread waits for, so one wait serves them all.
 * A link of its own bells is opened by its place too (`linkMemoryAt`); one handed
 * a bell is handed whole, as its ends.
 *
 * @param {LinkOptions} [options]
 * @returns {{ a: LinkEnd, b: LinkEnd }}
 */
export function createLinkMemory(options = {}){
    const { capacity = LINK_BYTES, words = 4, slots = 1, stash = STASH_BYTES, bellA,
        bellB } = options;
    const shape = { capacity, words, slots, stash,
        gather: gatherOf(options.gather, capacity).bytes };
    const parts = partsOf(shape);
    const memory = options.memory ?? newBuffer(linkBytes(options));
    const at = options.memory === undefined ? 0 : options.at ?? 0;
    /** @param {number} offset */
    const there = offset=>({ memory, at: at + offset });
    const forA = bellA ?? createDoorbell(there(parts.bellA));
    const forB = bellB ?? createDoorbell(there(parts.bellB));
    createRingMemory({ capacity, ...there(0) });
    createRingMemory({ capacity, ...there(parts.ring) });
    const block = placeIn('link', there(parts.block), parts.blockBytes);
    const head = new Int32Array(block.buffer, block.at, HEAD_WORDS);
    head[WORDS] = words;
    head[SLOTS] = slots;
    head[GATHER] = parts.gather.bytes;
    head[BELLS] = bellA === undefined && bellB === undefined ? OWN_BELLS : 0;
    drawNumber(head, NUMBERS);
    drawNumber(head, NUMBERS + 2);
    for (const k of [0, 1])
    {
        createLendingMemory({ memory, at: at + parts.stashAt + k * parts.lent,
            slots: stashSlots(stash), stash });
    }
    // Each side's place to gather in last, its own: what the side reads of it is its own.
    placeIn('link', there(parts.gatherAt), 2 * parts.gather.placed);
    // The layout word last: a thread that finds it finds the rest written.
    Atomics.store(head, LAYOUT, LINK_LAYOUT);
    return endsAt(memory, at, shape, forA, forB);
}

/**
 * The memory of a link another thread made at byte `at` of `memory`
 * (`createLinkMemory` with its own bells), its shape read from the memory - its rings'
 * capacity, its calls in place, its stashes, its places to gather in: a thread handed
 * only the place opens either side of it, as a value call can hand a place and not
 * views. Each side is open once at a time (`openLink`): a second opening of a side
 * is refused while the first holds it. Throws where no link lies there, or where the
 * link was made with bells handed to it, which the place does not say.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @returns {{ a: LinkEnd, b: LinkEnd }}
 */
export function linkMemoryAt(memory, at){
    const ring = ringMemoryAt(memory, at);
    const capacity = ring.data.length;
    const buffer = /** @type {SharedArrayBuffer} */ (ring.control.buffer);
    const blockAt = at + 2 * ringBytes({ capacity }) + 2 * doorbellBytes();
    if (blockAt + HEAD_WORDS * 4 > buffer.byteLength)
    {
        throw new WrongLayout('link', { at });
    }
    const head = new Int32Array(buffer, blockAt, HEAD_WORDS);
    if (Atomics.load(head, LAYOUT) !== LINK_LAYOUT)
    {
        throw new WrongLayout('link', { at });
    }
    if (head[BELLS] !== OWN_BELLS)
    {
        throw new WrongLayout('link', { at, detail: 'made with bells handed to it: its ends'
            + ' are handed whole' });
    }
    const words = head[WORDS];
    const slots = head[SLOTS];
    const blockBytes = Math.ceil(checkCalls(words, slots) / 64) * 64;
    const { stash } = lendingMemoryAt(memory, blockAt + blockBytes);
    const shape = { capacity, words, slots, stash, gather: head[GATHER] };
    if (at + linkBytes(shape) > buffer.byteLength)
    {
        throw new WrongLayout('link', { at, detail: 'its range lies past the memory' });
    }
    const parts = partsOf(shape);
    return endsAt(memory, at, shape, { buffer, index: (at + parts.bellA) / 4 },
        { buffer, index: (at + parts.bellB) / 4 });
}

/** A side's words of calls in place. @param {number} size @param {number} slots */
const sideWords = (size, slots)=>alignUp(CALLS_HEAD + slots * (SLOT_HEAD + 2 * size), LINE_WORDS)
    + LINE_WORDS;

/**
 * A side's methods of a fixed schema, by target and method: the types of a call's
 * arguments and of its answer (`FixedSchema`). Declared by the side that calls; the
 * schema crosses with the method's name, once.
 *
 * @typedef {Record<string, Record<string, { args: readonly ('i32' | 'u32' | 'f64' | 'string')[],
 *     answer: 'i32' | 'u32' | 'f64' | 'void' }>>} Methods
 */

/**
 * What a side answers the other's value calls with: a handler per target and
 * method, which may return a promise, its answer sent when it settles.
 * The host implements it: a minor version adds to it only members that are optional.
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
 * The host implements it: a minor version adds to it only members that are optional.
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
 *     onReleaseFailure?: (error: unknown) => void,
 *     onSendFailure?: (error: unknown) => void, methods?: Methods, lendFrom?: number,
 *     arena?: import('./arena.js').Arena }}
 *     [options]  identity: the opening thread's; a side is open once at a time, and one held
 *     by an identity said gone is taken over by the next opening (`openEnd`); with none, the
 *     side is held by this opening until the link ends. spinMs: the most a blocking wait
 *     looks before it sleeps, or what says so as each wait begins, the side's spin still
 *     learning under it (`spinUpTo`); by default as long as its waits learnt to.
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
 *     onSendFailure: what is handed a record of this side's given up after it waited to go,
 *     its sender told already (a call rejected, an awaited send settled, an asker answered
 *     the failure): counted (`sendFailures`), never thrown by a pump.
 *     methods: this side's calls of a fixed schema (`Methods`): their arguments and answers
 *     cross as the bytes their types say, checked against them as the call is made.
 *     lendFrom: the bytes from which this side lends private bytes through the stash rather
 *     than copy them through its ring (`LEND_FROM`); a whole number from 1, or Infinity to
 *     copy them all.
 *     arena: ranges of the link's own memory (`end.memory`, the run's) this side places a
 *     record in that is longer than the other side gathers one in, naming it instead; with
 *     none, such a record is refused.
 */
export function openLink(end, handlers = {}, { words: wordsHandler, spinMs, afterSend,
    onAfterSendFailure = e=>{
        throw e;
    }, unsentLimit = UNSENT_RINGS * end.out.data.byteLength,
    waitingLimit = WAITING_LIMIT, identity, onTellFailure, onSendFailure, methods,
    lendFrom = LEND_FROM, arena, onReleaseFailure = e=>console.error(e) } = {})
{
    if (!(lendFrom === Infinity || (Number.isInteger(lendFrom) && lendFrom >= 1)))
    {
        throw new RangeError(`link: lendFrom of ${lendFrom}: a whole number from 1, or Infinity`);
    }
    // A range is named by its offset in the link's memory, which the other side reads it in.
    if (arena !== undefined && arena.memory !== end.memory
        && !isBufferOf(end.memory, arena.memory?.buffer))
    {
        throw new RangeError('link: an arena over another memory than the link\'s own'
            + ' (end.memory): a range it takes would name bytes the other side does not read'
            + ' there');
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
    if (end.gatherIn?.bytes !== words[GATHER])
    {
        throw new WrongLayout('link');
    }
    inbound.gatherInto(end.gatherIn);
    /**
     * The longest record this side sends: one longer than its ring's longest goes in
     * parts, which the other side gathers in its place, as long as this side's.
     */
    const longest = Math.max(outbound.maxRecord, words[GATHER]);
    const bell = inbound.bell;
    if (inbound.closed())
    {
        throw new LinkClosed('opening a side');
    }
    // One opening a side at a time: what it was sent and what it sends is its own.
    const stride = sideWords(size, slots);
    const mine = HEAD_WORDS + end.side * stride;
    const theirs = HEAD_WORDS + (1 - end.side) * stride;
    /** This side's own line: its words no other side writes. */
    const ownLine = mine + stride - LINE_WORDS;
    /** What this side's server, and the other side's, are found by in a thread (`serveHere`). */
    const ourNumber = sideNumber(words, end.side);
    /** The other side's server in this thread, looked for at a wait (`servedHere`). */
    const theirServer = serverLook(sideNumber(words, 1 - end.side));
    const guard = openEnd(words, ownLine + OWNER, OPENINGS, identity,
        `link: side ${end.side === 0 ? 'a' : 'b'}`);
    const releaseEnd = ()=>{
        if (guard.holds())
        {
            guard.release();
            outbound.bell.ring();
        }
    };
    // The stashes, each side's end held as the link's: this side lends through the
    // one it writes and reads the other's.
    /** @type {ReturnType<typeof openLender>} */
    let lender;
    /** @type {ReturnType<typeof openBorrower>} */
    let borrower;
    try
    {
        // A sender closing with no reader may already have returned its placed
        // records. Publish ownership before the last check, so either it sees
        // this opening or this opening refuses the closed link.
        if (inbound.closed())
        {
            throw new LinkClosed('opening a side');
        }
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
        releaseEnd();
        throw e;
    }
    const opening = Atomics.add(words, OPENINGS, 1) + 1;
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
        staleTells: 0, placed: 0, placedBytes: 0, sendFailures: 0, promiseCalls: 0,
        roomWaits: 0, roomWaitedMs: 0, roomWaitedMsPeak: 0 };
    /** When the send now blocking first found no room, 0 while none does. */
    let roomFrom = 0;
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
     * encode meets it: a record's are lent all together as it goes (`lendAll`). The first
     * `pendingCount`, counted, not cut: `length = 0` lets an array's room go, and every
     * send made it again.
     *
     * @type {any[]}
     */
    const pendingNow = [];
    let pendingCount = 0;
    /** `pendingNow` emptied, its room kept: the bytes let go of, so none is held past its send. */
    const pendingDone = ()=>{
        for (let k = 1; k < pendingCount; k += 2)
        {
            pendingNow[k] = null;
        }
        pendingCount = 0;
    };
    /** Whether the encode under way writes into the ring's room, to go at once: no copy. */
    let inRing = false;
    /**
     * The views of the stash this side handed its handlers, by view: each one's
     * lend; and those lends held, `READ` while their handler runs or `KEPT`.
     *
     * @type {WeakMap<ArrayBufferView, number>}
     */
    const lendsOf = new WeakMap();
    /**
     * By the lend's low 32 bits, which tell apart any two held at once: a lend is its slot and a
     * number above it. What is kept there says the whole lend, as one before it had the same bits:
     * itself while it is read, -1 less it once kept.
     *
     * @type {import('./by-number.js').ByNumber<number>}
     */
    const held = byNumber();
    /** How `lend` is held, `READ` or `KEPT`; -1 where it is not. @param {number} lend */
    const holdOf = lend=>{
        const what = held.get(lend | 0);
        return what === lend ? READ : what === -1 - lend ? KEPT : -1;
    };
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
            if (!isBufferOf(memory, view.buffer) && !sameRun(view.buffer, memory.buffer))
            {
                throw new Error('link: a view of shared memory the link cannot name: only one of'
                    + ' the memory both sides share crosses, as its range, never as a copy');
            }
            // A view inside the stashes is a lend's bytes, going back as its handler
            // settles: they cross as bytes. Any other names the memory, the stashes'
            // bytes it covers included - live memory, as every range is.
            if (view.byteOffset < stashFrom || view.byteOffset + view.byteLength > stashTo)
            {
                return true;
            }
            if (view.byteLength > end.lendOut.stash)
            {
                throw new RangeError(`link: a view of ${view.byteLength} bytes inside the`
                    + ` stashes at [${stashFrom}, ${stashTo}), longer than a stash: a lend's`
                    + ' bytes cross as bytes, lent again, and these fit no stash');
            }
            return false;
        },
        /** @param {Uint8Array} bytes @param {number} at */
        lend: (bytes, at)=>{
            // A buffer (`buffer`) goes as it is; a room lent already throws here, nothing sent.
            const room = lender.holdsRoom(bytes);
            // Copied by Uint8Array's own slice: a Buffer's own makes a view of the same
            // bytes, which its owner may write again before the record goes.
            pendingNow[pendingCount++] = at;
            pendingNow[pendingCount++] = inRing || room ? bytes
                : Uint8Array.prototype.slice.call(bytes);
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
            (takenLends ??= spareLends.pop() ?? []).push(lend);
            held.set(lend | 0, lend);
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
        held.delete(lend | 0);
        borrower.done(lend);
        outbound.bell.ring();
    };
    /**
     * Lists of lends read no more, for the next records. Emptied by its pops, which keep the room
     * a `length = 0` would let go.
     *
     * @type {number[][]}
     */
    const spareLends = [];
    /** @type {number[]} */
    const NO_LENDS = [];
    /** @param {number[]} lends */
    const spendLends = lends=>{
        if (lends === NO_LENDS || spareLends.length >= LISTS_KEPT)
        {
            return;
        }
        while (lends.length > 0)
        {
            lends.pop();
        }
        spareLends.push(lends);
    };
    /** The lends a handler was handed given back as it settled, but those it kept. @param {number[] | null} lends */
    const release = lends=>{
        if (lends === null || state.let)
        {
            return;
        }
        for (let k = 0; k < lends.length; k++)
        {
            if (holdOf(lends[k]) === READ)
            {
                giveBackLend(lends[k]);
            }
        }
        spendLends(lends);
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
     * The ranges of the arena this side placed records in that went and are not read yet:
     * each given back once the other side marks it read (`giveBackRead`), or at the side's
     * reader's end. Given back by this side, which took them: an arena is its thread's.
     *
     * @type {Uint8Array[]}
     */
    const placedOut = [];
    /** The word of `range` the other side marks it read by. @param {Uint8Array} range */
    const readWord = range=>new Int32Array(range.buffer, range.byteOffset - PLACED_HEAD, 1);
    /** `range`, a view `spill.take` answered, back to the arena. @param {Uint8Array} range */
    const giveRange = range=>/** @type {import('./arena.js').Arena} */ (arena).give(
        range.byteOffset - PLACED_HEAD, range.length + PLACED_HEAD);
    /** The ranges the other side read, given back. */
    const giveBackRead = (all = false)=>{
        for (let i = placedOut.length - 1; i >= 0; i--)
        {
            const range = placedOut[i];
            if (all || Atomics.load(readWord(range), 0) !== 0)
            {
                giveRange(range);
                placedOut[i] = placedOut[placedOut.length - 1];
                placedOut.pop();
            }
        }
    };
    /** The range the encode under way last took: the record's, once the encode returned. @type {Uint8Array | null} */
    let spilled = null;
    /** Why the arena last refused a range (`spill`). */
    let refusedWhy = '';
    /**
     * Where a record longer than the other side gathers one in is written as it is
     * encoded (`codec.js`'s `Spill`): ranges of the arena. A refusal of the arena's
     * refuses the record, naming it; no wait for room, which only the other side's
     * reading of what this side placed before frees.
     *
     * @type {import('./codec.js').Spill | null}
     */
    const spill = arena === undefined ? null : {
        from: longest,
        take: (bytes, written)=>{
            if (placedOut.length > 0)
            {
                giveBackRead();
            }
            let at;
            try
            {
                at = arena.take(bytes + PLACED_HEAD, 8);
            }
            catch (e){
                refusedWhy = `the arena refused ${bytes + PLACED_HEAD} bytes`;
                throw tooLong(written, true, refusedWhy, e);
            }
            if (at < 0)
            {
                refusedWhy = `the arena has no room for ${bytes + PLACED_HEAD} bytes`;
                throw tooLong(written, true, refusedWhy);
            }
            const range = new Uint8Array(bufferReaching(memory, at + PLACED_HEAD + bytes),
                at + PLACED_HEAD, bytes);
            Atomics.store(readWord(range), 0, 0);
            spilled = range;
            return range;
        },
        give: range=>{
            if (range === spilled)
            {
                spilled = null;
            }
            giveRange(range);
        },
        refused: (e, length, exact)=>(e instanceof LinkRecordRefused
            ? tooLong(length, !exact, refusedWhy, e.cause) : e),
    };
    /**
     * `record` copied into a range of the arena: one made apart that turned out longer than
     * the other side gathers one in (bytes that could not be lent after all, a method's
     * strings), without an arena refused. The range.
     *
     * @param {Uint8Array} record
     */
    const placeCopy = record=>{
        if (spill === null)
        {
            throw tooLong(record.length);
        }
        let range;
        try
        {
            range = spill.take(record.length, record.length);
        }
        catch (e){
            throw spill.refused?.(e, record.length, true);
        }
        spilled = null;
        range.set(record);
        return range;
    };
    /**
     * The record naming `body`, a record in a range of the arena, `range`'s start: what
     * crosses in the ring for it.
     *
     * @param {Uint8Array} body
     */
    const namePlaced = body=>{
        const named = new Uint8Array(PLACED_RECORD);
        const view = new DataView(named.buffer);
        named[0] = PLACED;
        view.setFloat64(1, body.byteOffset, true);
        view.setFloat64(9, body.length, true);
        counts.placed++;
        counts.placedBytes += body.length;
        return named;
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
     * @type {import('./by-number.js').ByNumber<WaitingCall>}
     */
    const waiting = byNumber();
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
     * What asks that ended waited with, for the next ones: as many as were ever inside one
     * another.
     *
     * @type {WaitingCall[]}
     */
    const asksFree = [];
    /** @returns {WaitingCall} */
    const askMade = ()=>({ resolve: askAnswered, reject: askFailed, target: '', method: '',
        value: undefined, error: undefined, id: 0, timeoutMs: 0 });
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
     * begun is finished, its parts being one stream. `leave` is when its sender
     * stops waiting for the rest of it once begun: Infinity but for a call's
     * name, whose rest goes on a later flush once the call's time ran out.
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
     * A record placed in the arena is `body`, where it lies in `range` (what the arena
     * gave), its lends written there; `record` is what names it (`PLACED`). The range is
     * given back where the record is taken back, else once the other side read it.
     *
     * @type {ReturnType<typeof createQueue<{ record: Uint8Array, until: number, leave: number,
     *     expire: WaitingCall | null, fresh: boolean, lends: number[] | null,
     *     pending: any[] | null, held: number,
     *     tried: number, settle: ((error?: unknown) => void) | null,
     *     range: Uint8Array | null, body: Uint8Array | null }>>}
     */
    const unsent = createQueue();
    /**
     * Whether a record unsent waits for room to lend its values in, which the other side may keep,
     * and not for the ring's alone, which any wait of that side's frees.
     */
    const lendsWait = ()=>unsent.length > 0 && unsent.some(hasPending);
    const hasPending = (/** @type {{ pending: any[] | null }} */ entry)=>entry.pending !== null;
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
     * `entry`, out of `unsent` before any of it went, let go of: its lends and its range
     * back, as the other side will never read them.
     *
     * @param {{ record: Uint8Array, held: number, lends: number[] | null,
     *     range: Uint8Array | null }} entry
     */
    const takenBack = entry=>{
        leftUnsent(entry);
        withdrawLends(entry.lends);
        if (entry.range !== null)
        {
            giveRange(entry.range);
            entry.range = null;
        }
    };
    /**
     * The records this opening wrote whole into its ring: a call in place of a method says
     * how many went before it, and the other side handles those first.
     */
    let recordsOut = 0;
    /** Whether this side told its outbound ring it wants room (`wantRoom`). */
    let wantingRoom = false;
    /**
     * Records waiting for room, said to the other side before a wait on the bell, so
     * that room it frees rings the bell: whether it was said now, the caller's next
     * turn trying again to send them before it waits, so room freed before the ask is
     * not missed. Every wait on the bell asks: a wait that did not would sleep through
     * the room its records wait for. `flushIn` takes the ask back once all went.
     */
    const askRoom = ()=>{
        if (unsent.length === 0 || wantingRoom)
        {
            return false;
        }
        wantingRoom = true;
        outbound.wantRoom(true);
        return true;
    };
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
     * @param {number} [until]  when the wait stops
     * @param {boolean} [begun]  a record begun, whose room found late is still taken: what
     *     went of it is the reader's already
     */
    const roomFor = (length, most, until = Infinity, begun = false)=>{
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
            const served = servedHere(theirServer);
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
                if (!begun && performance.now() >= until)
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
        takenBack(entry);
        return true;
    };
    /**
     * The refusal of a record longer than the other side's place to gather it in, which
     * this side has no range of its arena to place in: with no arena, or one with no room.
     *
     * @param {number} length @param {boolean} [more]  longer than `length`, not that long
     * @param {string} [why] @param {unknown} [cause]  the arena's refusal, where it threw
     */
    const tooLong = (length, more = false, why = 'no arena to place it in: open the side with'
        + ' one over the link\'s memory (openLink\'s arena), or lend large bytes through the'
        + ' stash (lendFrom, link.buffer)', cause = undefined)=>new LinkRecordRefused(length, !more,
        longest, why, cause);
    /**
     * `failure` sent as record `kind` of `first`: whole; where its record is refused (longer
     * than the other side gathers one in), cut to what fits (`LinkFailureCut`) - its name,
     * its code and as much of its message as goes - so it reaches its caller all the same.
     * A failure to nobody throws, as any send does.
     *
     * @param {number} kind @param {number} first @param {unknown} failure
     */
    const sendFailure = (kind, first, failure)=>{
        const whole = failureOf(failure);
        try
        {
            sendRecord(kind, first, 0, whole);
            return;
        }
        catch (e){
            if (toNobody(e))
            {
                throw e;
            }
        }
        const length = encodeValue(whole, RECORD_HEAD).length;
        const code = /** @type {any} */ (whole).code;
        /** @type {Cut} */
        let cut = [length, String(whole.name), typeof code === 'string'
            || typeof code === 'number' ? code : null, whole.message.slice(0, longest)];
        // Halved until it fits: the message first, then the name, then the code, and last
        // the length alone - a number, 18 bytes with the record's head at most, where the
        // smallest link's longest record is 28 (a ring of 64 bytes, no place to gather in).
        while (typeof cut !== 'number' && encodeValue(cut, RECORD_HEAD).length > longest)
        {
            if (cut[3] !== '')
            {
                cut[3] = halfOf(cut[3]);
            }
            else if (cut[1] !== '')
            {
                cut[1] = halfOf(cut[1]);
            }
            else if (cut[2] !== null)
            {
                cut[2] = null;
            }
            else
            {
                cut = length;
            }
        }
        sendRecord(kind, first, FAILURE_CUT, cut);
    };
    /**
     * The record at the head of what waits, none of it gone, given up with `error`: its
     * sender told - a call's promise rejected (or the blocking ask waiting on it failed), an
     * awaited send settled, an answer's asker sent the failure instead - and the flush goes
     * on (`TOLD`), the failure counted and handed to `onSendFailure`, never thrown again by
     * a pump into a caller who did not make the call. One whose sender nobody can tell (a
     * call told, kept for a later pump) is thrown, by the send that blocks or the pump.
     *
     * @param {NonNullable<ReturnType<typeof unsent.peek>>} entry @param {Error} error
     * @returns {never}
     */
    const refuseUnsent = (entry, error)=>{
        unsent.shift();
        const head = entry.body ?? entry.record;
        takenBack(entry);
        const kind = head[0];
        const id = wordAt(head, 1);
        const call = kind === CALL ? waiting.get(id) : undefined;
        if (call !== undefined)
        {
            waiting.delete(id);
            call.reject(error);
        }
        entry.settle?.(error);
        if (kind === ANSWER)
        {
            sendFailure(ANSWER, id, error);
        }
        if (call === undefined && entry.settle === null && kind !== ANSWER)
        {
            throw error;
        }
        counts.sendFailures++;
        onSendFailure?.(error);
        throw TOLD;
    };
    /** Every record waiting given up: none of it goes, and the stash takes its lends back. */
    const dropUnsent = ()=>{
        for (const entry of unsent.takeAll())
        {
            withdrawLends(entry.lends);
            if (entry.range !== null)
            {
                giveRange(entry.range);
            }
            entry.settle?.(new LinkClosed('a call told'));
        }
        unsentAt = 0;
        unsentBytes = 0;
    };
    /** A lend's number as its bytes go in a record: by a view of a record none is made for it. */
    const lendWord = new Float64Array(1);
    const lendBytes = new Uint8Array(lendWord.buffer);
    /** What `lend` is told of bytes that are this thread's own, set at each. */
    const ownBytes = { bytes: NO_BYTES };
    /**
     * The bytes of `pending`'s first `count` entries lent, each lend written in `target`
     * where it says: the lends; or null where one finds no room, those taken withdrawn. A
     * record never holds room in the stash while it waits for more: the other side frees a
     * room only once it reads the record that lent it, so a record holding some of its
     * own, or a record behind it holding any, would wait for ever.
     *
     * @param {any[]} pending @param {number} count  its first entries, at and bytes, a pair
     *     a lend @param {Uint8Array} target
     */
    const lendAll = (pending, count, target)=>{
        /** @type {number[]} */
        const lends = spareLends.pop() ?? [];
        for (let k = 0; k < count; k += 2)
        {
            ownBytes.bytes = pending[k + 1];
            const lend = lender.lend(0, ownBytes.bytes.length, ownBytes);
            ownBytes.bytes = NO_BYTES;
            if (lend < 0)
            {
                withdrawLends(lends);
                spendLends(lends);
                return null;
            }
            lends.push(lend);
            lendWord[0] = lend;
            for (let b = 0; b < 8; b++)
            {
                target[pending[k] + b] = lendBytes[b];
            }
        }
        for (let k = 1; k < count; k += 2)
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
            entry.lends = lendAll(pending, pending.length, entry.body ?? entry.record);
            if (entry.lends === null)
            {
                entry.tried ||= performance.now();
            }
            // No room: copied through the ring where it fits. That room may be kept by a thread
            // that waits for this very record, or for one behind it, and every wait of its reads
            // the ring. At once on a side served on its event loop, which has no other look to
            // come; one that waits here, or pumps itself, looks for the room a while first.
            const copied = entry.lends === null
                && (state.looping || performance.now() - entry.tried >= LEND_WAIT_MS)
                && (entry.body ?? entry.record).length + entry.held + COPY_ROOM * pending.length
                    <= longest;
            if (copied || (entry.lends === null && lender.figures().outstanding === 0))
            {
                // Not all at once in a stash that holds nothing of this side's - more bytes
                // than it has, or rooms that do not lie side by side: no wait brings the
                // room, so they cross copied through the ring, as bytes past the stash do,
                // or in a range of the arena past what the other side gathers.
                let record = unlend(entry.body ?? entry.record, pending);
                if (record.length > longest || entry.body !== null)
                {
                    let range;
                    try
                    {
                        range = placeCopy(record);
                    }
                    catch (e){
                        refuseUnsent(entry, /** @type {Error} */ (e));
                    }
                    if (entry.range !== null)
                    {
                        giveRange(entry.range);
                    }
                    entry.range = range;
                    entry.body = range.subarray(0, record.length);
                    record = namePlaced(entry.body);
                }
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
                roomFrom ||= performance.now();
                const served = servedHere(theirServer);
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
                    takenBack(entry);
                    entry.expire !== null && expireCall(entry.expire);
                    continue;
                }
                // Its bytes in the stash before any of it goes: no room there is as
                // no room in the ring. One given up, its sender told, leaves the next.
                let lent = true;
                if (entry.pending !== null)
                {
                    try
                    {
                        lent = lendRecord(entry, block);
                    }
                    catch (e){
                        if (e === TOLD)
                        {
                            continue;
                        }
                        throw e;
                    }
                }
                const record = entry.record;
                let expired = false;
                // Built in the ring's record, spilling into parts past its longest, its
                // length said so the other side refuses it at once where its place is
                // short; one record that fits goes whole and is read in place.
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
                                takenBack(entry);
                                entry.expire !== null && expireCall(entry.expire);
                                expired = true;
                            }
                            break;
                        }
                        roomFrom ||= performance.now();
                        const begun = unsentAt > 0;
                        try
                        {
                            at = roomFor(least, left, begun ? entry.leave : entry.until, begun);
                        }
                        catch (e){
                            // Its sender waits no more: the rest of a record begun goes on a
                            // later flush, with nobody waiting for it.
                            entry.leave = Infinity;
                            throw e;
                        }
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
                if (entry.range !== null)
                {
                    placedOut.push(entry.range);
                }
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
            if (roomFrom !== 0)
            {
                const waited = performance.now() - roomFrom;
                roomFrom = 0;
                counts.roomWaits++;
                counts.roomWaitedMs += waited;
                counts.roomWaitedMsPeak = Math.max(counts.roomWaitedMsPeak, waited);
            }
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
     * @param {WaitingCall | null} [expire]  the call that fails if it is not begun by `until`
     * @param {any[] | null} [pending]  its bytes to lend through the stash (`unsent`)
     * @param {((error?: unknown) => void) | null} [settle]  where its sender awaits its going:
     *     then it never blocks
     * @param {number} [leave]  when its sender stops waiting for the rest of it once begun,
     *     the rest going on a later flush: Infinity for a record its sender needs whole
     * @param {Uint8Array | null} [range]  the range of the arena `record` lies in, to place
     *     it there and send its name: the range the sender's once this is called
     */
    const send = (record, until = Infinity, expire = null, pending = null, settle = null,
        leave = Infinity, range = null)=>
    {
        const copies = heldBy(pending);
        const block = sendBlocks(settle);
        const body = range === null ? null : record;
        const named = body === null ? record : namePlaced(body);
        const ticket = unsent.push({ record: named, until, leave, expire,
            fresh: unsent.length === 0, lends: null, pending, held: copies, settle, range, body,
            tried: 0 });
        unsentBytes += named.length + copies;
        counts.unsentBytesPeak = Math.max(counts.unsentBytesPeak, unsentBytes);
        try
        {
            flush(block);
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
    /**
     * Whether a record sent now, `settle` its sender's awaiting of its going, is sent
     * blocking: only where nothing waits before it, its sender awaits nothing, the thread may
     * block, and it does not serve this side on its event loop (`serve`): that loop is what all
     * others wait for, the end of a side that will read no more among them, so a record with no
     * room waits there and goes as room comes.
     *
     * @param {((error?: unknown) => void) | null} settle
     */
    const sendBlocks = settle=>settle === null && unsent.length === 0 && !wording
        && !state.looping && mayBlock();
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
     * @param {number} [until] @param {WaitingCall | null} [expire]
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
        // A string's room is the most its text takes: what is not written goes unsent.
        const fixedBytes = fixed === null ? 0 : fixedMost(fixed, value, repeat);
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
                            written = putFixed(fixed, value, writeView(bytes), at + RECORD_HEAD,
                                repeat, at + room);
                        }
                    }
                    catch (e){
                        outbound.abandon();
                        throw e;
                    }
                    // No room in the stash for all its bytes: the record is made apart, as
                    // one past the room tried, and waits for it.
                    const lends = written < 0 || pendingCount === 0 ? NO_LENDS
                        : lendAll(pendingNow, pendingCount, bytes);
                    if (written >= 0 && lends !== null)
                    {
                        putHead(bytes, at, kind, first, second);
                        outbound.commit(RECORD_HEAD + written);
                        recordsOut++;
                        spendLends(lends);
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
                    pendingDone();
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
        /** The range of the arena the record lies in, where it is longer than the other side gathers. */
        let range = null;
        try
        {
            if (fixed === null)
            {
                record = encodeValue(value, RECORD_HEAD, place, spill);
                range = spilled;
                spilled = null;
            }
            else
            {
                // Strings whose most passes the longest record, where no arena places it,
                // are tried in that: what does not fit is a record too long, never a buffer
                // of their most made.
                const most = RECORD_HEAD + fixedBytes;
                const over = spill === null && fixed.texts > 0 && most > longest;
                record = new Uint8Array(over ? longest : most);
                let written;
                try
                {
                    written = putFixed(fixed, value, new DataView(record.buffer), RECORD_HEAD,
                        repeat);
                }
                catch (e){
                    throw over && e instanceof RangeError ? tooLong(longest, true) : e;
                }
                if (written < fixedBytes)
                {
                    record = record.slice(0, RECORD_HEAD + written);
                }
            }
            putHead(record, 0, kind, first, second);
            if (range === null && record.length > longest)
            {
                range = placeCopy(record);
                record = range.subarray(0, record.length);
            }
        }
        catch (e){
            pendingDone();
            throw e;
        }
        // A record placed is named in the ring: the room tried for the next stays.
        const tried = range === null ? record.length : 0;
        while (guess < tried && guess < outbound.maxRecord)
        {
            guess *= 2;
        }
        const pending = pendingCount > 0 ? pendingNow.slice(0, pendingCount) : null;
        pendingDone();
        // A name's sender needs it begun by its call's deadline, not whole: the rest goes
        // on (`nameOf`).
        return send(record, until, expire, pending, settle, kind === NAME ? until : Infinity,
            range);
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
     * A call with a deadline (`until`, its `timeoutMs` for the error) sends its
     * name by that deadline where the send blocks for room (`sendBlocks`), and
     * is `LinkNotSent` where the name could not go by then: none of it went,
     * the name taken back and not kept, so a later call sends it again; or a
     * part went, the rest left to go on a later flush with nobody waiting for
     * it (`leave`), the name kept, as the other side will have it whole. The
     * deadline is looked at again once the name went: a name that took the
     * call's time leaves the call unsent. A call whose time had run out before
     * it began (a timeout of 0) still makes its one attempt at once. Where the
     * send does not block, the name waits to go whatever the time, and the
     * call's own record is taken back at its deadline: a name taken back there
     * could leave a later call of it, behind, naming a number never sent.
     *
     * @param {string} target @param {string} method
     * @param {((error?: unknown) => void) | null} [settle]
     * @param {number} [until] @param {number} [timeoutMs]
     */
    const nameOf = (target, method, settle = null, until = Infinity, timeoutMs = Infinity)=>{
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
        const timed = until !== Infinity && sendBlocks(settle);
        const started = timed ? performance.now() : 0;
        let cut = false;
        try
        {
            sendRecord(NAME, number, 0, fixed === null ? [target, method]
                : [target, method, fixed.signature], timed ? until : Infinity, null,
            settle === null ? null : noSettle);
        }
        catch (e){
            // A part out: the record at the head, begun, is this name's.
            if (e !== NOT_SENT || unsentAt === 0)
            {
                if (namesSent === number + 1)
                {
                    namesSent = number;
                }
                throw e === NOT_SENT ? notSent(callName(target, method), timeoutMs) : e;
            }
            cut = true;
        }
        // A reset taken while the name went (a send that waited for room pumps)
        // started the numbers again: this one is not kept, so no two names
        // ever share a number here.
        if (epoch === nameEpoch)
        {
            if (ofTarget === undefined)
            {
                ofTarget = new Map();
                nameNumbers.set(target, ofTarget);
            }
            ofTarget.set(method, number);
        }
        if (cut || (timed && started < until && performance.now() >= until))
        {
            throw notSent(callName(target, method), timeoutMs);
        }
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
            if (ok)
            {
                try
                {
                    // An answer of a fixed schema is said so (2): its asker reads its bytes
                    // by the type the call's schema says.
                    sendRecord(ANSWER, id, fixed === null ? 1 : 2, value, undefined, null, null,
                        fixed);
                    return;
                }
                catch (e){
                    if (toNobody(e))
                    {
                        throw e;
                    }
                    value = e;
                }
            }
            sendFailure(ANSWER, id, value);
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
        throw lateFailures.length === 1 ? lateFailures.pop()
            : new LinkAnswersNotSent(lateFailures.splice(0));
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
            result = run(handler, args);
            argLists.letGo(args);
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
     * A handler's promise settled as `dispatch`'s answer: by a record used again once it is, whose
     * two functions are made once.
     *
     * @param {Promise<unknown>} result @param {number} id
     * @param {Named | number} named
     */
    const settleWhen = (result, id, named)=>{
        const one = settlersFree.pop() ?? newSettler();
        one.id = id;
        one.named = named;
        // The engine's own, itself where it is one: another's `then` may call more than once.
        return Promise.resolve(result).then(one.done, one.failed);
    };
    /**
     * @typedef {{ id: number, named: Named | number, done: (value: any) => void,
     *     failed: (e: any) => void }} Settler
     */
    /** @type {Settler[]} */
    const settlersFree = [];
    /** @returns {Settler} */
    const newSettler = ()=>{
        /** @type {Settler} */
        const one = { id: 0, named: 0, done: value=>settleBy(one, true, value),
            failed: e=>settleBy(one, false, e) };
        return one;
    };
    /** @param {Settler} one @param {boolean} ok @param {any} value */
    const settleBy = (one, ok, value)=>{
        const { id, named } = one;
        one.named = 0;
        settlersFree.push(one);
        try
        {
            settleCall(id, named, ok, value);
        }
        catch (e){
            failedLate(e);
        }
    };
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
        releaseWhen(settling, lends);
    };
    /**
     * Apart from `releaseAfter`, whose closure every call with bytes would make a scope for.
     *
     * @param {Promise<unknown>} settling @param {number[]} lends
     */
    const releaseWhen = (settling, lends)=>{
        const done = ()=>release(lends);
        settling.then(done, done);
    };

    /**
     * A burst told each among the records taken (`taken`), while its calls run: it keeps
     * its place until its last call begins, so a handler that pumps goes on with the
     * burst before any record after it. Its state is its own, kept in its entry where its
     * lends were (`taken`) from its first call: a pump inside a call of it may run the
     * burst's last call while the call that pumped is still running, and the burst's
     * lends go back only once every call of it has returned (`running`) and every promise
     * they made has settled (`settling`, the list made at the first).
     *
     * @typedef {{ next: number, running: number, settling: Promise<unknown>[] | null,
     *     lends: number[] | null }} Burst
     */
    /**
     * Runs the burst at `at` among the records taken - `count` calls of one method, each
     * its own list of arguments - from its next call to its end, here or in a pump a
     * handler of it makes. Before its last call the burst leaves its place, and its lends
     * are given back once the last of its calls to return has returned and every call
     * settled.
     *
     * @param {number} at
     */
    const runBurst = at=>{
        const count = taken[at + 1];
        const named = taken[at + 2];
        const value = taken[at + 3];
        const each = !(value instanceof Unread) && value !== undefined;
        const kept = taken[at + 4];
        /** @type {Burst} */
        const own = kept !== null && !Array.isArray(kept) ? kept
            : (taken[at + 4] = { next: 0, running: 0, settling: null, lends: kept });
        while (own.next < count)
        {
            const k = own.next++;
            if (own.next === count)
            {
                leave(at);
            }
            own.running++;
            const one = dispatch(-1, named, each ? value[k] : value);
            own.running--;
            if (one !== undefined)
            {
                (own.settling ??= []).push(one);
            }
            if (own.running === 0 && own.next === count && own.lends !== null)
            {
                releaseAfter(own.settling === null ? undefined : Promise.allSettled(own.settling),
                    own.lends);
            }
        }
    };
    /** The lists the other side's calls hand their arguments in. */
    const argLists = openLists();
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
     * value and the lends of its bytes in the stash (or null) - a burst's state
     * once its calls began (`Burst`); `takenAt` the next to handle and
     * `takenEnd` past the last. A record a pump of named methods ran ahead of
     * those before it (`handleOnly`) stays in its place as `RUN_AHEAD`, passed
     * over. The list keeps its length, written over from the start once all is
     * handled, so a record makes no room of it.
     *
     * @type {any[]}
     */
    const taken = [];
    let takenAt = 0;
    let takenEnd = 0;
    /**
     * Moved each time the list starts again from its first entry (all of it handled, or
     * the side reset): a place in it found before then names another record now.
     */
    let takenRestarts = 0;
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
    let recordsIn = words[ownLine + TAKEN];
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
     * How often the other side called each method and the bytes of its calls' records, by the
     * number its name has now (`tallies`) and by the name, kept past a reset (`handedOf`).
     * Found once, as its name comes, so a call only adds.
     *
     * @type {{ count: number, bytes: number }[]}
     */
    const tallies = [];
    /** @type {Map<string, Map<string, { count: number, bytes: number }>>} */
    const handedOf = new Map();
    /** The tally of `target`'s `method`. @param {string} target @param {string} method */
    const tallyOf = (target, method)=>{
        const ofTarget = handedOf.get(target) ?? new Map();
        handedOf.set(target, ofTarget);
        const tally = ofTarget.get(method) ?? { count: 0, bytes: 0 };
        ofTarget.set(method, tally);
        return tally;
    };
    /** A call of name `number`, `bytes` of it, counted. @param {number} number @param {number} bytes */
    const tallied = (number, bytes)=>{
        const tally = tallies[number];
        if (tally !== undefined)
        {
            tally.count++;
            tally.bytes += bytes;
        }
    };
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
        if (kind === PLACED)
        {
            takePlaced(bytes, at, length);
            return;
        }
        if (kind > TELL)
        {
            throw new Error(`link: no record is of kind ${kind} (the other side not 2.0?)`);
        }
        const first = wordAt(bytes, at + 1);
        const second = wordAt(bytes, at + 5);
        if (kind === CALL || kind === TELL)
        {
            tallied(second, length);
        }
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
            value = fixed === undefined ? decodeValue(bytes, at + RECORD_HEAD, at + length, place,
                kind === CALL || kind === TELL ? argLists.listOf : null)
                : fixed === null ? undefined
                    : readFixed(fixed, readView(bytes), at + RECORD_HEAD, length - RECORD_HEAD,
                        kind === TELL ? first : 0, argLists.listOf);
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
            tallies[first] = tallyOf(value[0], value[1]);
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
            tallies.length = 0;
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
     * A record the other side placed in a range of its arena, read where it lies there as
     * one in the ring is (`takeRecord`), then marked read, its sender rung to give the
     * range back. What is decoded from it is its own (`decodeValue`): nothing handed on
     * reads the range after.
     *
     * @param {Uint8Array} bytes @param {number} at @param {number} length  its name
     */
    const takePlaced = (bytes, at, length)=>{
        const named = new DataView(bytes.buffer, bytes.byteOffset + at, length);
        const from = length === PLACED_RECORD ? named.getFloat64(1, true) : -1;
        const count = length === PLACED_RECORD ? named.getFloat64(9, true) : -1;
        if (!(Number.isInteger(from) && from >= PLACED_HEAD && from % 8 === 0
            && Number.isInteger(count)
            && count >= RECORD_HEAD && reaches(memory, from + count)))
        {
            throw new Error(`link: a record placed of ${count} bytes at ${from}, named in`
                + ` ${length}, that lies in no range of the link's memory`);
        }
        const buffer = bufferReaching(memory, from + count);
        const body = new Uint8Array(buffer, 0, from + count);
        try
        {
            if (body[from] === PLACED)
            {
                throw new Error(`link: a record placed at ${from} names another`);
            }
            takeRecord(body, from, count);
        }
        finally
        {
            Atomics.store(new Int32Array(buffer, from - PLACED_HEAD, 1), 0, 1);
            outbound.bell.ring();
        }
    };
    /**
     * A record where it lies in the ring, no view made of it (`drainAt`); one
     * that came in parts, gathered in this side's place (`gatherIn`). A record cut - the side that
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
        words[ownLine + TAKEN] = recordsIn;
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
            failures.set(first, second === FAILURE_CUT && !(value instanceof Unread)
                ? failureCut(value) : value);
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
            else if (second === FAILURE_CUT)
            {
                call.reject(failureCut(value));
            }
            else if (ok)
            {
                call.resolve(value);
            }
            else
            {
                call.reject(value);
            }
            if (call.again === true)
            {
                call.resolve = call.reject = noSettle;
                callsFree.push(call);
            }
        }
    };

    /**
     * A request or an answer of `length` bytes that a slot does not hold, said: made apart
     * from the calls that refuse it, whose size is every call's.
     *
     * @param {string} what @param {number} length
     */
    const notInSlot = (what, length)=>new RangeError(
        `link: ${what} of ${length} bytes, a slot holds ${size * 4}`);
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
     * The failure of the call of words being answered, sent as a value before its answer
     * (to nobody where the other side reads no more): apart from the answer, whose size
     * is every call's.
     *
     * @param {unknown} failure
     */
    const sendWordsFailure = failure=>{
        try
        {
            sendFailure(WORDS_FAILED, callsTaken, failure);
        }
        catch (e){
            if (!toNobody(e))
            {
                throw e;
            }
        }
    };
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
        const inWords = words[theirSlots[slotOf(callsTaken)].at + METHOD] === 0;
        // A record of it would go after those that have no room, which may be the asker's to give.
        const here = failure !== undefined && !notRunHere && inWords && lendsWait();
        try
        {
            if (here)
            {
                length = writeFailure(theirSlots[slotOf(callsTaken)].answer, failure);
            }
            else if (failure !== undefined && !notRunHere)
            {
                sendWordsFailure(failure);
            }
        }
        finally
        {
            // The slot answered however its failure's send ended: a throw of it leaves the
            // call failed, never the slot held and every call after it unanswered.
            const at = theirSlots[slotOf(callsTaken)].at;
            holding = false;
            words[at + FAILED] = failure === undefined ? 0 : notRunHere ? NOT_RUN_IN_PLACE
                : here ? FAILED_HERE : 1;
            words[at + ANSWER_BYTES] = failure === undefined || here ? length : 0;
            ordered ||= !inWords;
            failing ||= failure !== undefined && !here && !notRunHere;
            callsTaken = (callsTaken + 1) | 0;
            // Within a pass over the calls waiting, the count goes out once, at its end.
            if (passing)
            {
                answersOwed = true;
            }
            else
            {
                publishAnswers();
            }
        }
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
    /** Whether one of those is a method's, and whether the failure of one is a record sent. */
    let ordered = false;
    let failing = false;
    /** Whether a call of words is being run: what it sends waits for no room (`sendBlocks`). */
    let wording = false;
    /**
     * Publishes the count of the other side's calls answered, once what this
     * side sent before them is all in the ring: a failure goes as a record
     * before its answer, and a side that cannot block keeps what has no room
     * yet for its next pump (`unsent`); published sooner, the asker would see
     * the answer and look for a failure not there. A method's answer keeps that order too, but
     * where a record waits for room to lend in, as one of words does always: that room may be
     * the asker's to give back, asleep till it is answered (a program that asked its keeper to
     * put out a page).
     */
    const publishAnswers = ()=>{
        if (unsent.length > 0 && (failing || (ordered && !lendsWait())))
        {
            answersOwed = true;
            return;
        }
        answersOwed = false;
        ordered = false;
        failing = false;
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
        wording = true;
        try
        {
            const said = /** @type {WordsHandler} */ (wordsHandler)(slot.request, slot.answer,
                words[slot.at + REQUEST_BYTES]);
            if (said !== undefined)
            {
                if (!(said >= 0 && said <= size * 4))
                {
                    throw notInSlot('an answer', said);
                }
                length = said;
            }
        }
        catch (e){
            failure = e ?? new Error('link: a call in place failed');
        }
        try
        {
            answerWords(failure, length);
        }
        finally
        {
            wording = false;
        }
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
            const length = words[slot.at + REQUEST_BYTES];
            tallied(number, length);
            args = /** @type {any[]} */ (readFixed(fixed.args, slot.requestView, 0, length, 0,
                argLists.listOf));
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
     * a value call it is, in order with the others. How many. With `only`, only calls of
     * the methods it names, past the records before them it leaves taken (`pumpOnly`), and of
     * words where `onlyWords`.
     *
     * @param {Record<string, string[]> | null} [only]
     */
    const serveSlots = (only = null)=>{
        if (holding || Atomics.load(words, theirs + ASKED) === callsTaken)
        {
            return 0;
        }
        // A pass inside a pass - a handler that pumps - leaves the publishing to the outer.
        if (passing)
        {
            return serveSlotsIn(only);
        }
        passing = true;
        try
        {
            return serveSlotsIn(only);
        }
        finally
        {
            passing = false;
            if (answersOwed)
            {
                publishAnswers();
            }
        }
    };
    /** Whether the pump under way of only some calls runs the calls of words too. */
    let onlyWords = false;
    /** `serveSlots`'s pass itself. */
    /** @param {Record<string, string[]> | null} only */
    const serveSlotsIn = only=>{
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
                if (wordsHandler === undefined || (only !== null && !onlyWords))
                {
                    break;
                }
                serveWord(slot);
                count++;
                continue;
            }
            const served = serveMethodSlot(slot, method, only);
            if (served < 0)
            {
                break;
            }
            count += served;
        }
        return count;
    };
    /**
     * The next call in place of the pass, a method's (`method`, its name's number and 1):
     * the records its side sent before it handled first, else the call itself - what was
     * handled, or -1 where the pass stops at it. Apart from the pass, whose size is every
     * call of words'.
     *
     * @param {ReturnType<typeof slotsOf>[number]} slot @param {number} method
     * @param {Record<string, string[]> | null} only
     */
    const serveMethodSlot = (slot, method, only)=>{
        // Its records before it are in the ring, written before its count: taken
        // and handled first. A call of an opening before this one's asks no order.
        const ahead = ((callsTaken - slotFloor) | 0) < 0 ? 0
            : (words[slot.at + MARK] - recordsIn) | 0;
        if (ahead > 0)
        {
            const got = inbound.drainAt(take, ahead);
            if (got === 0)
            {
                return -1;
            }
            if (only !== null)
            {
                return handleOnly(only);
            }
            handleTaken();
            return got;
        }
        if (only !== null && !isNamed(only, names[method - 1] ?? method - 1))
        {
            return -1;
        }
        serveMethod(slot, method - 1);
        return 1;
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
     * The failure of call `n`, in slot `slot`, thrown, the slot free again: apart from
     * `finish`, whose size is every call's.
     *
     * @param {number} slot @param {number} n @param {string} what
     * @param {string | undefined} method
     * @returns {never}
     */
    const throwFailed = (slot, n, what, method)=>{
        owners[slot] = FREE;
        if (words[mySlots[slot].at + FAILED] === NOT_RUN_IN_PLACE)
        {
            throw new LinkNotSent(saidOf(what, method), NOT_RUN);
        }
        if (words[mySlots[slot].at + FAILED] === FAILED_HERE)
        {
            throw readFailure(mySlots[slot].answerBytes, words[mySlots[slot].at + ANSWER_BYTES]);
        }
        // Its failure was sent before its answer: with the answer seen, it is in.
        if (!failures.has(n))
        {
            pump();
        }
        const failure = failures.get(n) ?? new Error('link: a call in place failed');
        failures.delete(n);
        throw failure;
    };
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
            throwFailed(slot, n, what, method);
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

    /**
     * A blocking call in place whose wait failed: its answer, if one comes, goes to
     * nobody - where its side still owns the slot, which one that ended meanwhile does not.
     *
     * @param {number} slot
     */
    const givenUp = slot=>{
        if (!state.ended)
        {
            owners[slot] = LATER;
            later++;
            laterReads[slot] = ()=>undefined;
            laterResolves[slot] = laterRejects[slot] = ()=>{};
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
        // After the drain, before what it took is handled: a range the other side marked
        // read before it sent what came is seen so, and back before an answer settles.
        if (placedOut.length > 0)
        {
            giveBackRead();
        }
        if (takenAt < takenEnd)
        {
            handleTaken();
        }
        // A side with no handler of words looks at its calls in place only once the other
        // side said it calls methods there: a plain load, no fence, set before that side's
        // first such call is counted, so the pump its ring wakes sees it.
        if (wordsHandler !== undefined || words[CALLS_METHODS_AT + 1 - end.side] !== 0)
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
    /**
     * A pump of only the calls of the methods `only` names (`{ target: [method, ...] }`):
     * those calls run - records taken, in order among themselves, then calls in place
     * - and nothing else does: every other record stays taken, in its place, for the
     * next full pump, and a call in place of a method not named stops the calls in place
     * after it there too. What it ran. What the calls run send goes out, the count of
     * calls in place answered included; nothing else is looked at - a close, answers to
     * this side's calls, failures kept - until a full pump.
     *
     * @param {Record<string, string[]>} only @param {boolean} withWords  the calls of words too
     */
    const pumpOnly = (only, withWords)=>{
        flushUnlessClosed();
        inbound.drainAt(take);
        let count = takenAt < takenEnd ? handleOnly(only) : 0;
        if (withWords || words[CALLS_METHODS_AT + 1 - end.side] !== 0)
        {
            const outer = onlyWords;
            onlyWords = withWords;
            try
            {
                count += serveSlots(only);
            }
            finally
            {
                onlyWords = outer;
            }
        }
        return count;
    };
    /**
     * A pump's `only`, null where its options name none; throws where `only` names no
     * methods: an object of targets, each a list of method names. `words` alone names none.
     *
     * @param {{ only?: unknown, words?: boolean } | null} options
     * @returns {Record<string, string[]> | null}
     */
    const onlyOf = options=>{
        const only = options?.only === undefined && options?.words === true ? NO_METHODS
            : options?.only;
        if (only === undefined)
        {
            return null;
        }
        if (typeof only !== 'object' || only === null || Array.isArray(only)
            || !namesMethods(/** @type {Record<string, unknown>} */ (only)))
        {
            throw new TypeError('link: a pump\'s only names methods by target: { target:'
                + ' [method, ...] }');
        }
        return /** @type {Record<string, string[]>} */ (only);
    };
    /**
     * Whether `named`, what a call's name stood for, is a method `only` names.
     *
     * @param {Record<string, string[]>} only @param {Named | number} named
     */
    const isNamed = (only, named)=>typeof named !== 'number' && Object.hasOwn(only, named[0])
        && only[named[0]].includes(named[1]);
    /**
     * The calls of the methods `only` names among the records taken, run in the order
     * they came, the records around them left in their places: how many.
     *
     * @param {Record<string, string[]>} only
     */
    const handleOnly = only=>{
        let count = 0;
        // Each turn goes on from the record it ran: those before it are not named, and
        // stay so. A handler's own pump may move the head past it, or start the list
        // again (`takenRestarts`), and the turn then looks from the head: looking from the
        // head every turn made a pump past one record not named quadratic.
        let from = takenAt;
        let restarts = takenRestarts;
        for (;;)
        {
            let at = restarts === takenRestarts && from > takenAt ? from : takenAt;
            for (; at < takenEnd; at += 5)
            {
                const kind = taken[at];
                if ((kind === CALL || kind === TELL) && isNamed(only, taken[at + 2]))
                {
                    break;
                }
            }
            if (at >= takenEnd)
            {
                return count;
            }
            count++;
            from = at;
            restarts = takenRestarts;
            runTaken(at);
        }
    };
    /**
     * The record taken at `at` run: a burst a call at a time (`runBurst`), any other
     * record handled once it left its place.
     *
     * @param {number} at
     */
    const runTaken = at=>{
        const kind = taken[at];
        const first = taken[at + 1];
        if (kind === TELL && first > 0)
        {
            runBurst(at);
            return;
        }
        const second = taken[at + 2];
        const value = taken[at + 3];
        const lends = taken[at + 4];
        leave(at);
        handle(kind, first, second, value, lends);
    };
    /** The records taken and not handled yet, handled in the order they came. */
    const handleTaken = ()=>{
        // Each turn looks again: a handler's own pump moves the head (`leave`).
        for (let at = takenAt; at < takenEnd; at = takenAt)
        {
            runTaken(at);
        }
    };
    /**
     * The record taken at `at` handled: what it held let go of. At the head, the head
     * moves past it and past those run ahead of it (`RUN_AHEAD`), and where all is handled
     * the list starts again, for what a handler's own pump takes; anywhere else, it is
     * marked `RUN_AHEAD` in its place.
     *
     * @param {number} at
     */
    const leave = at=>{
        taken[at + 3] = undefined;
        taken[at + 4] = null;
        if (at !== takenAt)
        {
            taken[at] = RUN_AHEAD;
            return;
        }
        takenAt = at + 5;
        while (takenAt < takenEnd && taken[takenAt] === RUN_AHEAD)
        {
            takenAt += 5;
        }
        if (takenAt === takenEnd)
        {
            takenAt = 0;
            takenEnd = 0;
            takenRestarts++;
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
    /** How long the call noted next was waited for: a word, as a fraction handed on is a number made. */
    const waited = new Float64Array(1);
    /** @param {string} target @param {string} method */
    const note = (target, method)=>{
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
        entry.waitedMs += waited[0];
    };

    /**
     * Whether `serve` goes on, whether its loop runs, and whether the link is
     * closed: an object, so the loop reads what `close` wrote.
     */
    /**
     * `let`: the end is closed to pumps and sends. Only finishRelease may
     * still wait for records the other side has yet to read.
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
     * The link's end let go of, once: what waited to be sent given up, the stashes'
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
                bell.quit(serveSleep);
                // Neither side waits for the other while still owning its reader.
                releaseEnd();
                finishRelease();
            }
        }
    };
    /** What `whenReleased` answers until the side lets go: made at the first asking. */
    const readerAt = theirs + stride - LINE_WORDS + OWNER;
    /** @typedef {{ quit: WaitQuit, gone?: ReturnType<import('./identity.js').Identities['waitFreed']> }} ReleaseWait */
    const released = { promise: /** @type {Promise<void> | null} */ (null), settle: ()=>{},
        done: false, wait: /** @type {ReleaseWait | null} */ (null) };
    const stopWaiting = ()=>{
        const pendingRead = released.wait;
        released.wait = null;
        if (pendingRead)
        {
            pendingRead.gone?.cancel();
            bell.quit(pendingRead.quit);
        }
    };
    /** Keep failed ranges for the next whenReleased call. @param {unknown} error */
    const releaseFailed = error=>{
        stopWaiting();
        try
        {
            onReleaseFailure(error);
        }
        catch (e){
            console.error(e);
        }
    };
    /** @param {number} seen @param {number} reader */
    const awaitReader = (seen, reader)=>{
        if (released.wait !== null)
        {
            return;
        }
        const quit = { asleep: false, ended: false };
        const gone = reader > 0 ? identity?.identities.waitFreed(reader) : undefined;
        const pendingRead = { quit, gone };
        released.wait = pendingRead;
        const rung = bell.waitAsync(seen, undefined, quit);
        const ready = gone ? Promise.race([rung, gone.promise]) : rung;
        void ready.then(()=>{
            if (released.wait === pendingRead)
            {
                stopWaiting();
                finishRelease();
            }
        }, error=>{
            if (released.wait === pendingRead)
            {
                releaseFailed(error);
            }
        });
    };
    const finishRelease = ()=>{
        try
        {
            if (placedOut.length && !identity?.fenced())
            {
                // Sample before checking both conditions. A drain or a
                // close that raced either check has already rung the bell.
                const seen = bell.seen();
                const reader = Atomics.load(words, readerAt);
                const ended = reader === 0 || reader > 0 && identity?.identities.freed(reader);
                giveBackRead(ended);
                if (placedOut.length)
                {
                    awaitReader(seen, reader);
                    return;
                }
            }
            placedOut.length = 0;
            stopWaiting();
            released.done = true;
            released.settle();
        }
        catch (e){
            releaseFailed(e);
        }
    };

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
     * As many as ever slept at once, each used again once its wait ended.
     *
     * @type {SideWait[]}
     */
    const sleepers = [];
    const spareSleepers = /** @type {typeof createSpares<SideWait>} */ (createSpares)();
    /**
     * The serve's own wait, which its loop goes on from.
     *
     * @type {import('./bell.js').WaitQuit}
     */
    const serveSleep = { asleep: false, ended: false, over: undefined,
        broke: undefined };
    /** @returns {SideWait} */
    const newSleeper = ()=>{
        /** @type {SideWait} */
        const sleeper = { asleep: false, ended: false, wakes: null, woke: false, failed: false,
            error: undefined,
            wake: ()=>{
                sleeper.woke = true;
                bell.quit(sleeper);
            },
            fail: error=>{
                sleeper.failed = true;
                sleeper.error = error;
                bell.quit(sleeper);
            },
            over: how=>{
                const { wakes, woke, failed, error, then } = sleeper;
                sleeper.wakes = null;
                sleeper.then = null;
                sleeper.broke = undefined;
                sleeper.error = undefined;
                spareSleepers.push(sleeper);
                if (wakes !== null)
                {
                    stopListening(wakes, sleeper);
                }
                if (failed)
                {
                    throw error;
                }
                const ended = woke ? 'woke' : how;
                then !== null && then(ended);
                return ended;
            }, then: null, broke: undefined };
        sleepers.push(sleeper);
        return sleeper;
    };
    /**
     * A wait on the side's bell on the event loop, which a close ends at once: `closed`.
     *
     * @param {number} seen @param {number} [timeoutMs]
     * @param {readonly Promise<unknown>[]} [wakes]
     */
    const sleepAsync = (seen, timeoutMs, wakes)=>{
        const sleeper = spareSleepers.pop() ?? newSleeper();
        sleeper.ended = false;
        sleeper.woke = false;
        sleeper.failed = false;
        if (wakes?.length)
        {
            sleeper.wakes = wakes;
            listen(wakes, sleeper);
        }
        return bell.waitAsync(seen, timeoutMs, sleeper);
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
     * What `waitFor` ends with when no answer will come - closed (`CLOSED_WAIT`), a side of
     * this thread that served nothing (`UNSERVED_WAIT`), or out of time - made apart from
     * its loop, whose size is every call's.
     *
     * @param {number} why @param {string} what @param {string | undefined} method
     * @param {number} timeoutMs @param {boolean} beforeSend
     */
    const waitFailure = (why, what, method, timeoutMs, beforeSend)=>{
        const said = saidOf(what, method);
        return why === CLOSED_WAIT ? new LinkClosed(said)
            : why === UNSERVED_WAIT ? new Error(`link: ${said}: the other side is in this`
                + ' thread and answered nothing in place')
                : beforeSend ? notSent(said, timeoutMs) : new LinkNotAnswered(said, timeoutMs);
    };
    /**
     * `waitFor`'s sleep on the bell from the count `seen`, until something comes or
     * `until`, past which it throws; none where it asked the other side for room now, the
     * wait's next turn trying its records again first (`askRoom`). Apart from the loop,
     * whose size is every call's.
     *
     * @param {number} seen @param {number} until @param {string} what
     * @param {string | undefined} method @param {number} timeoutMs @param {boolean} beforeSend
     */
    const sleepFrom = (seen, until, what, method, timeoutMs, beforeSend)=>{
        // An endless wait reads no clock: a number made on the heap each time.
        const left = until === Infinity ? Infinity : until - performance.now();
        if (left <= 0)
        {
            throw waitFailure(TIMED_WAIT, what, method, timeoutMs, beforeSend);
        }
        if (!askRoom() && bell.wait(seen, left, look()) === 'woke')
        {
            counts.slept++;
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
                    throw waitFailure(CLOSED_WAIT, what, method, timeoutMs, beforeSend);
                }
                // The other side is in this thread, which this wait holds: it
                // answers here, or never.
                const served = servedHere(theirServer);
                if (served > 0)
                {
                    continue;
                }
                if (served === 0)
                {
                    throw waitFailure(UNSERVED_WAIT, what, method, timeoutMs, beforeSend);
                }
                sleepFrom(seen, until, what, method, timeoutMs, beforeSend);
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
        timers.end();
        for (const call of waiting.takeAll())
        {
            call.reject(new LinkClosed(callName(call.target, call.method)));
        }
        laterTimers.end();
        for (let slot = 0; slot < slots; slot++)
        {
            if (owners[slot] === LATER)
            {
                owners[slot] = FREE;
                later--;
                laterRejects[slot](new LinkClosed('a call in place'));
            }
            laterReads[slot] = laterResolves[slot] = laterRejects[slot] = /** @type {any} */ (null);
        }
        taken.length = 0;
        takenAt = 0;
        takenEnd = 0;
        takenRestarts++;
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
        const slot = slotOf(callsSent);
        return owners[slot] === FREE ? slot : claimOut(what, until, timeoutMs);
    };
    /**
     * `claim` of a slot still out: its answer settled, or waited for - apart from
     * `claim`, whose size is every call's.
     *
     * @param {string} what @param {number} until @param {number} timeoutMs
     */
    const claimOut = (what, until, timeoutMs)=>{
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
     * A method's call in place at `at` marked with the records sent before it, and this
     * side said to call methods there: apart from `sendInPlaceIn`, whose size is every
     * call's.
     *
     * @param {number} at
     */
    const markMethod = at=>{
        words[at + MARK] = recordsOut;
        if (words[CALLS_METHODS_AT + end.side] === 0)
        {
            words[CALLS_METHODS_AT + end.side] = 1;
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
            markMethod(at);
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
            throw notInSlot(what, bytes.length);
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
     * Fails a call as not sent, its deadline passed before its record began to go; the other
     * side never runs it. A record begun is finished, its parts one stream.
     *
     * @param {WaitingCall} call
     */
    const expireCall = call=>{
        const id = /** @type {number} */ (call.id);
        if (waiting.get(id) !== call)
        {
            return;
        }
        waiting.delete(id);
        timers.clear(id);
        call.reject(notSent(callName(call.target, call.method),
            /** @type {number} */ (call.timeoutMs)));
    };
    /**
     * Sends call `id` of `call`'s target and method, its answer to `call.resolve` or
     * `call.reject`; a link closed fails it with `LinkClosed`, which it throws.
     *
     * @param {number} id @param {any[]} args @param {WaitingCall} call
     * @param {number} until  when it fails not answered, Infinity for never
     * @param {number} timeoutMs  the wait it was given, for the error
     * @returns {number}  the ticket its record is taken back by (`takeUnsent`), -1 where it went
     */
    const sendCall = (id, args, call, until, timeoutMs)=>{
        const { target, method } = call;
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
            waiting.set(id, call);
            counts.waitingPeak = Math.max(counts.waitingPeak, waiting.size);
            const name = nameOf(target, method, null, until, timeoutMs);
            if (until !== Infinity)
            {
                call.id = id;
                call.timeoutMs = timeoutMs;
            }
            ticket = sendRecord(CALL, id, name, args, until, until === Infinity ? null : call,
                null, fixed === null ? null : fixed.args);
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

    /** The records of calls that were answered, for the next ones. @type {WaitingCall[]} */
    const callsFree = [];
    /**
     * The record of the call being sent, settled by the two.
     *
     * @param {(value: any) => void} resolve @param {(error: Error) => void} reject
     */
    const callOf = (resolve, reject)=>{
        const call = callsFree.pop() ?? { resolve, reject, target: '', method: '', id: 0,
            timeoutMs: 0, ticket: -1, again: true };
        call.resolve = resolve;
        call.reject = reject;
        call.target = callTarget;
        call.method = callMethod;
        return call;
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
        sendCall(callId, args, callOf(resolve, reject), Infinity, Infinity);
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
        callId = id;
        callTarget = target;
        callMethod = method;
        callArgs = args;
        callUntil = until;
        callTimeoutMs = timeoutMs;
        return new Promise(sendTimed);
    };
    let callUntil = 0;
    let callTimeoutMs = 0;
    /**
     * The executor of every call with a deadline, as `sendNow`.
     *
     * @param {(value: any) => void} resolve @param {(error: Error) => void} reject
     */
    const sendTimed = (resolve, reject)=>{
        const args = callArgs;
        callArgs = NO_ARGS;
        const id = callId;
        const until = callUntil;
        const call = callOf(resolve, reject);
        const ticket = sendCall(id, args, call, until, callTimeoutMs);
        // Its time may have run out before it began: `expireCall` failed it.
        if (waiting.get(id) === call)
        {
            call.ticket = ticket;
            timers.arm(id, until, callLate);
        }
    };
    /** The time of call `id` ran out. @param {number} id */
    const callLate = id=>{
        const call = waiting.get(id);
        if (call === undefined)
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
        const what = `${call.target}.${call.method}`;
        const timeoutMs = /** @type {number} */ (call.timeoutMs);
        if (takeUnsent(/** @type {number} */ (call.ticket)))
        {
            call.reject(notSent(what, timeoutMs));
            return;
        }
        late.add(id);
        call.reject(new LinkNotAnswered(what, timeoutMs));
    };

    /** `serve`'s turns, until the side is closed, then the other side's last word. */
    const serveLoop = ()=>new Promise((resolve, reject)=>{
        /** When the event loop last had a turn for sure (`SERVE_MS`). */
        let turned = performance.now();
        // One function goes on after every wait and turn: an `await` makes two of its own and a
        // context at each, beside the promise it waits for.
        const goOn = ()=>{
            try
            {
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
                    if (handled > 0 && performance.now() - turned >= SERVE_MS)
                    {
                        turnThen(afterTurn);
                        return;
                    }
                    // A side that asked one thing asks the next straight after; the page's own
                    // thread does not look for it. As long as this side's waits learnt to (or its
                    // `spinMs`): calls spaced past the look teach it to look less, and a side idle
                    // most of the time spends no core on looks that find nothing.
                    if (handled > 0 && mayBlock() && sleep(seen, SPIN_MS, look()) !== 'timed-out')
                    {
                        continue;
                    }
                    if (askRoom())
                    {
                        continue;
                    }
                    // One wait on one word: what the other side sends, room it frees
                    // for records still to send, and a record a call left unsent here
                    // all ring this side's bell, so no wait is left behind for another.
                    // A close ends it at once.
                    serveSleep.ended = false;
                    if (bell.waitOver(seen, undefined, serveSleep) === null)
                    {
                        return;
                    }
                }
                // Closed here: the close read the last word and let go of the memory.
                if (!state.let)
                {
                    lastRead();
                }
            }
            catch (e){
                reject(e);
                return;
            }
            resolve(undefined);
        };
        const afterTurn = ()=>{
            turned = performance.now();
            goOn();
        };
        serveSleep.over = goOn;
        serveSleep.broke = reject;
        goOn();
    });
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
     * @param {number} [until] @param {WaitingCall | null} [expire]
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
    /**
     * Handles what the other side sent - with `only` (`{ target: [method, ...] }`), only
     * the calls of the methods it names (`pumpOnly`), with `words` the calls of words, alone
     * or with them. How many.
     *
     * @param {{ only?: Record<string, string[]>, words?: boolean }} [options]
     */
    const pump = options=>{
        const only = options === undefined ? null : onlyOf(options);
        // A side that let go of the link's memory reads none of it again.
        if (state.let)
        {
            return 0;
        }
        enterSide();
        try
        {
            return only === null ? pumpIn() : pumpOnly(only, options?.words === true);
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
     * @param {number} timeoutMs @param {number} until @param {FixedSchema} fixed
     */
    const askInPlace = (target, method, args, timeoutMs, until, fixed)=>{
        if (unsent.length > 0 || owners[slotOf(callsSent)] !== FREE || closed())
        {
            return NOT_IN_PLACE;
        }
        const started = performance.now();
        // Sent as a record before the call, the first time: what it sends meanwhile may
        // take the slot, or leave records waiting.
        const number = nameOf(target, method, null, until, timeoutMs);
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
            n = sendInPlaceIn(slot, putFixed(fixed.args, args, mySlots[slot].requestView, 0),
                WAITED, number + 1);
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
                givenUp(slot);
                throw e;
            }
        }
        readPart = fixed.answer;
        answerView = mySlots[slot].answerView;
        const value = finish(slot, n, readInPlace, target, method);
        waited[0] = performance.now() - started;
        note(target, method);
        return value;
    };
    /**
     * `ask` till `until`, the end of its `timeoutMs`.
     *
     * @param {string} target @param {string} method @param {any[]} args
     * @param {number} timeoutMs @param {number} until @returns {any}
     */
    const askUntil = (target, method, args, timeoutMs, until)=>{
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
        if (fixed !== null && fixedMost(fixed.args, args) <= size * 4
            && fixed.answer.bytes <= size * 4)
        {
            const answered = askInPlace(target, method, args, timeoutMs, until, fixed);
            if (answered !== NOT_IN_PLACE)
            {
                return answered;
            }
        }
        const id = takeId(target, method);
        const started = performance.now();
        // One of those asks that ended made: a wait that throws leaves its own behind.
        const got = asksFree.pop() ?? askMade();
        got.target = target;
        got.method = method;
        got.id = id;
        got.timeoutMs = until === Infinity ? 0 : timeoutMs;
        const ticket = sendCall(id, args, got, until, timeoutMs);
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
        waited[0] = performance.now() - started;
        note(target, method);
        const { value, error } = got;
        got.value = got.error = undefined;
        asksFree.push(got);
        if (error !== undefined)
        {
            throw error;
        }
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
            if (handledNow(ready) || (askRoom() && handledNow(ready)))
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
         * @param {readonly Promise<unknown>[]} [wakes] Host answers to wake a sleeping side.
         * @returns {Promise<'handled' | WaitEnd>}
         */
        idleAsync(timeoutMs = Infinity, ready = undefined, wakes = undefined){
            /** @type {Promise<'handled' | WaitEnd>} */
            let result = ENDED_CLOSED;
            try
            {
                if (!state.let)
                {
                    const seen = bell.seen();
                    if (handledNow(ready) || (askRoom() && handledNow(ready)))
                    {
                        result = HANDLED;
                    }
                    else if (!closed())
                    {
                        return sleepAsync(seen, timeoutMs, wakes);
                    }
                }
            }
            catch (e){
                result = Promise.reject(e);
            }
            // Even when the pump already handled a record, observe any
            // rejected host answer. The immediate result takes precedence.
            if (wakes?.length)
            {
                observe(wakes);
            }
            return result;
        },

        /**
         * `idleAsync` for a loop that a kept function goes on with: what `idleAsync`'s promise
         * would settle with where it did not sleep, `then` not called; or null, and `then` is
         * called with how the wait ended as it does. No promise is made for it but the platform's
         * own. `fail` is told what the wait failed with; what `then` throws nothing catches.
         *
         * @param {(() => boolean) | undefined} ready
         * @param {(end: WaitEnd) => void} then @param {(error: unknown) => void} fail
         * @param {number} [timeoutMs]
         * @returns {'handled' | WaitEnd | null}
         */
        idleThen(ready, then, fail, timeoutMs = Infinity){
            if (state.let)
            {
                return 'closed';
            }
            const seen = bell.seen();
            if (handledNow(ready) || (askRoom() && handledNow(ready)))
            {
                return 'handled';
            }
            if (closed())
            {
                return 'closed';
            }
            const sleeper = spareSleepers.pop() ?? newSleeper();
            sleeper.ended = false;
            sleeper.woke = false;
            sleeper.failed = false;
            const how = bell.waitOver(seen, timeoutMs, sleeper);
            if (how !== null)
            {
                spareSleepers.push(sleeper);
                return how;
            }
            sleeper.then = then;
            sleeper.broke = fail;
            return null;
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
            counts.promiseCalls++;
            waited[0] = 0;
            note(target, method);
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
            // An endless one apart: its end, chosen between two, is a number V8 makes a call.
            return timeoutMs === Infinity ? askUntil(target, method, args, Infinity, Infinity)
                : askUntil(target, method, args, timeoutMs, deadlineOf(timeoutMs));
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
                    givenUp(slot);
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
         * of calls told (`tell`); the records it placed in its arena and their bytes; its
         * records given up after they waited, their senders told (`sendFailures`); the sends
         * that held this thread for room in the ring or the stash, how long in all and the
         * longest, calls answered meanwhile among it (`roomWaits`, `roomWaitedMs`,
         * `roomWaitedMsPeak`), each counted as it ends; and
         * what it asked with values, the most waited on first; and what the other side called
         * here by method, with the bytes of those calls as they crossed (bytes lent through
         * the stash not among them), the most bytes first.
         *
         * @returns {{ sent: number, woke: number, slept: number, afterSendFailures: number,
         *     unsentBytesPeak: number, waitingPeak: number, refused: number, lent: number,
         *     lentBytes: number, copiedBytes: number, kept: number, lateIds: number,
         *     tellFailures: number, inPlace: number, staleTells: number, placed: number,
         *     placedBytes: number, sendFailures: number,
         *     roomWaits: number, roomWaitedMs: number, roomWaitedMsPeak: number,
         *     calls: number, promiseCalls: number,
         *     waitedMs: number,
         *     asked: { name: string, count: number, waitedMs: number }[],
         *     handed: { name: string, count: number, bytes: number }[] }}
         */
        figures(){
            const rows = [...askedOf].flatMap(([target, ofTarget])=>[...ofTarget]
                .map(([method, entry])=>({ name: callName(target, method), ...entry })))
                .sort((x, y)=>y.waitedMs - x.waitedMs || y.count - x.count);
            return {
                ...counts,
                copiedBytes: place.copied,
                kept: held.count(was=>was < 0),
                lateIds: late.size,
                calls: rows.reduce((sum, row)=>sum + row.count, 0),
                waitedMs: rows.reduce((sum, row)=>sum + row.waitedMs, 0),
                asked: rows.slice(0, 16),
                handed: [...handedOf].flatMap(([target, ofTarget])=>[...ofTarget]
                    .map(([method, tally])=>({ name: callName(target, method), ...tally })))
                    .filter(({ count })=>count > 0)
                    .sort((x, y)=>y.bytes - x.bytes || y.count - x.count).slice(0, 32),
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
            if (holdOf(lend) < 0)
            {
                throw new Error('link: a view kept whose room was given back already');
            }
            held.set(lend | 0, -1 - lend);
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
            if (holdOf(lend) !== KEPT && !state.let)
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
         * makes or waits on: the link is closed for both. Before returning
         * the memory, check whenReleased(): a pump may still be leaving or
         * the peer may still be reading a record in this side's arena.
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
         * After close, the host confirms that a worker without a shared identity table has
         * terminated. Never infer this from an idle or slow reader.
         */
        peerTerminated(){
            if (!state.let || released.done)
            {
                return false;
            }
            const reader = Atomics.load(words, readerAt);
            if (!reader || (reader > 0 && identity)
                || Atomics.compareExchange(words, readerAt, reader, 0) !== reader)
            {
                return false;
            }
            finishRelease();
            return true;
        },

        /**
         * Null where this side touches the link's memory no more (closed and let go
         * of, or ended), else a promise settled once it does: after a close made
         * inside its own pump, once that pump has left, and for records placed
         * in the arena, once the peer has read them or ended. Only then may
         * the owner give back the memory.
         *
         * @returns {Promise<void> | null}
         */
        whenReleased(){
            // The owner may just have closed the peer on the same thread.
            // End the wait now, before it reuses the memory on this turn.
            if (state.let && !released.done)
            {
                finishRelease();
            }
            if (released.done)
            {
                return null;
            }
            released.promise ??= new Promise(resolve=>{
                released.settle = resolve;
            });
            return released.promise;
        },
    };
    const withdraw = serveHere(ourNumber, pump);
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
/**
 * A side's wait on its bell on the event loop, and what else may end it: the host's answers
 * (`idleAsync`'s `wakes`) it listens to, and which way one ended it.
 *
 * @typedef {WaitQuit & import('./wake.js').Listener & { wakes: readonly Promise<unknown>[] | null,
 *     woke: boolean, failed: boolean, error: unknown,
 *     then: ((end: WaitEnd) => void) | null }} SideWait
 */
