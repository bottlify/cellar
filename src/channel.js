/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Requests and answers between two threads through shared memory, with no
 * message between them: the asking side writes a request into a slot and
 * rings, the serving side reads it in place, writes its answer into a slot
 * of its own and rings back, and the asking side reads the answer in place.
 *
 * A message is a structured clone of what is sent and a task in the other
 * thread's event loop: a copy of the data, made and let go, and a wait for a
 * thread that may be busy. Here the bytes are written once, where the other
 * side reads them, and the other side need not return to its event loop to
 * see them: a thread that runs something long looks between two steps of it,
 * and one with nothing to do sleeps on the word that is rung. What is large
 * is not sent at all: a request names where it lies (a body in the cache, a
 * range of a shared buffer) and only the name goes through the channel.
 *
 * One asking side and one serving side; answers come back in the order the
 * requests went. A request is answered in the slot of the same number, so
 * the asking side keeps no more requests out than there are slots and
 * neither side ever waits for room in the other's slots.
 *
 * The counters are counts of requests ever written and ever read, not
 * positions: their difference is what is waiting, and they wrap at 2^32,
 * which the arithmetic here does too. A slot's bytes and length are written
 * with plain stores and published by the atomic store of its counter after
 * them; the other side reads the counter atomically before the slot, so on a
 * host that reorders plain stores (arm64) it never reads a slot before its
 * bytes. A side rings only when the other said it sleeps: each wait adds
 * itself to a count before it looks a last time, so a request written
 * between that look and the wait is either seen by the look or rung for.
 */

/* eslint-disable no-unmodified-loop-condition -- the counters move through serve and sendQueued, which the rule cannot see */
import { awake, checkBound, createSpin, createTimers, deadlineOf, lookAsync,
    publish as publishWord, serveHere, servedHere, serverLook, tellSleeps, timerAt,
    waitFor as waitWord, waitForAsync as waitWordAsync, wakeAsleep } from './bell.js';
import { WrongLayout, bytesOf, drawNumber, numberOf, placeIn } from './bytes.js';
import { openEnd } from './identity.js';
import { createQueue } from './queue.js';
import { readText, writeText } from './text.js';

/** A client's default bound on queued calls, in the channel's slots' bytes, as a Link side's. */
const UNSENT_SLOTS = 16;

/** The header, in 32-bit words. */
const HEADER_WORDS = 22;
/** Requests written, answers read, and the asking side's waits asleep on `ANSWERED`
 * (a blocking ask and the pump of calls may both be). */
const ASKED = 0;
const READ = 1;
const CLIENT_SLEEPS = 2;
/** Requests read (their slots free again), answers written, and the serving side's
 * waits asleep on `ASKED`. */
const TAKEN = 3;
const ANSWERED = 4;
const SERVER_SLEEPS = 5;
/** 1 once either side closed the channel; the slots and their bytes. */
const CLOSED = 6;
const SLOTS = 7;
const SLOT_BYTES = 8;
/**
 * The bells the two sides sleep on: the serving side's for requests, the
 * asking side's for answers. A side sleeps on its bell, not on the count it
 * waits for: a close moves the bells, and a count it may not move.
 */
const SERVER_BELL = 9;
const CLIENT_BELL = 10;
/** The layout, checked by both ends at open. */
const LAYOUT = 11;
/**
 * Who holds the asking end and who the serving one, each with the word saying
 * it is inside a call (`openEnd`), and the
 * openings with no identity made: one opening an end at a time, as what it
 * keeps of the answers owed to its requests is its own.
 */
const CLIENT_OWNER = 12;
const SERVER_OWNER = 14;
const OPENINGS = 16;
/** The channel's number, two words (`drawNumber`): a server of it found in place by it. */
const NUMBER = 17;
/** Where the serving side's thread sleeps, asleep for something else (`tellSleeps`), 0 awake. */
const SLEEPS_ON = 20;
/** Negative client id, last store (1), or the server cancelled its wait (2). */
const FINISHED = 19;
// Both a client takeover and cancellation can race the other end's
// last open step. Neither may replace cancellation or a final ack.
/** @param {Int32Array} words @param {number} next */
const publishUntilClosed = (words, next)=>{
    let seen = Atomics.load(words, FINISHED);
    while (seen <= 0)
    {
        const was = Atomics.compareExchange(words, FINISHED, seen, next);
        if (was === seen)
        {
            Atomics.notify(words, FINISHED);
            return;
        }
        seen = was;
    }
};
/** A word no zeroed or foreign memory holds: "CHN" and the layout's version. */
const CHANNEL_LAYOUT = 0x43484e07;
const RETIRED = -0x7fffffff;
/** The four counts, for a test that starts them near their wrap. */
export const COUNTS = Object.freeze([ASKED, TAKEN, ANSWERED, READ]);
/** The two bells, for a test of the close. */
export const BELLS = Object.freeze([SERVER_BELL, CLIENT_BELL]);
/** The word that says where the serving thread sleeps, for a test. */
export const SLEEPS_ON_WORD = SLEEPS_ON;
/** The closed word, for a test of what a close leaves. */
export const CLOSED_WORD = CLOSED;
/** @param {number} counter the bell of the side that waits for it */
const bellOf = counter=>(counter === ASKED ? SERVER_BELL : CLIENT_BELL);


/**
 * @typedef {Object} ChannelOptions
 * @property {number} [slots]  requests out at once, at most, a power of two (16)
 * @property {number} [slotBytes]  bytes of a request or an answer, at most (4096)
 * @property {WebAssembly.Memory | SharedArrayBuffer} [memory]  where it is placed
 * @property {number} [at]  its byte there, a multiple of 64
 */

/**
 * A channel's memory: its range of a shared buffer, as a view - handed to both
 * sides, each of which opens its end over it (`openClient`, `openServer`).
 *
 * @typedef {Uint8Array} ChannelMemory
 */

/**
 * The bytes a channel takes where it is placed (`createChannel`'s `memory` and `at`).
 *
 * @param {{ slots?: number, slotBytes?: number }} [options]
 */
export const channelBytes = ({ slots = 16, slotBytes = 4096 } = {})=>
    Math.ceil(channelShape(slots, slotBytes) / 64) * 64;

/** @param {number} slots @param {number} slotBytes */
const channelShape = (slots, slotBytes)=>{
    // A power of two: a request's slot is its count's low bits, which go on
    // in order across the count's wrap at 2^32; three slots would put the
    // requests counted 2^32 - 1 and 0 in one slot.
    if (!Number.isInteger(slots) || slots < 1 || (slots & (slots - 1)) !== 0
        || !Number.isInteger(slotBytes) || slotBytes < 0)
    {
        throw new RangeError(
            `channel: ${slots} slots of ${slotBytes} bytes (slots a power of two)`);
    }
    const bytes = HEADER_WORDS * 4 + 2 * slots * slotStride(slotBytes);
    // A slot's place is found by 32-bit arithmetic: the whole within 1 GiB.
    if (bytes > 1 << 30)
    {
        throw new RangeError(`channel: ${slots} slots of ${slotBytes} bytes take more than 1 GiB`);
    }
    return bytes;
};

/**
 * The memory of a new channel: at byte `at` of `memory` (a range of one shared
 * memory, `channelBytes` long, as every primitive is placed), or in a buffer of
 * its own.
 *
 * @param {ChannelOptions} [options]
 * @returns {ChannelMemory}
 */
export function createChannel({ slots = 16, slotBytes = 4096, memory, at } = {}){
    // A power of two: a request's slot is its count's low bits, which go on
    // in order across the count's wrap at 2^32; three slots would put the
    // requests counted 2^32 - 1 and 0 in one slot.
    const bytes = channelShape(slots, slotBytes);
    const place = placeIn('channel', { memory, at },
        memory === undefined ? bytes : channelBytes({ slots, slotBytes }));
    const words = new Int32Array(place.buffer, place.at, HEADER_WORDS);
    words[LAYOUT] = CHANNEL_LAYOUT;
    drawNumber(words, NUMBER);
    words[SLOTS] = slots;
    words[SLOT_BYTES] = slotBytes;
    return new Uint8Array(place.buffer, place.at, bytes);
}

/** A slot's bytes: its length word and its bytes, to a whole word. @param {number} slotBytes */
const slotStride = slotBytes=>4 + Math.ceil(slotBytes / 4) * 4;

/**
 * What a failure says of itself, as text: anything may be thrown, a thing
 * whose message is a getter that throws, or with no way to be a string.
 *
 * @param {unknown} failure
 */
const sayFailure = failure=>{
    try
    {
        return String(/** @type {any} */ (failure)?.message ?? failure);
    }
    catch {
        return 'a failure that says nothing of itself';
    }
};

/** Why a wait ended without what it waited for. */
export class ChannelClosed extends Error {
    constructor(){
        super('channel: closed');
        this.name = 'ChannelClosed';
    }
}

/** The answer to a request whose handler threw, or answered more than a slot holds. */
export class ChannelFailed extends Error {
    /** @param {string} message  what the serving side said of the failure */
    constructor(message){
        super(`channel: the serving side failed: ${message}`);
        this.name = 'ChannelFailed';
    }
}

/**
 * Why a call ended before its request was written, so the serving side never
 * runs it: no room for it by its time. Apart from `ChannelClosed`, and from
 * a call that went and was not answered in time.
 */
export class ChannelNotSent extends Error {
    /** @param {string} what  the call @param {string} why */
    constructor(what, why){
        super(`channel: ${what} not sent: ${why}`);
        this.name = 'ChannelNotSent';
    }
}

/**
 * Why a call that went was not answered by its time: the serving side may
 * run it still, and its answer, if one comes, is read by nobody. Apart from
 * `ChannelNotSent`, a call never sent, and `ChannelClosed`.
 */
export class ChannelNotAnswered extends Error {
    /** @param {string} what  the call @param {number | undefined} timeoutMs */
    constructor(what, timeoutMs){
        super(`channel: ${what} not answered in ${timeoutMs} ms`);
        this.name = 'ChannelNotAnswered';
    }
}

/**
 * What both ends share: the channel's words and slots, and the waits.
 *
 * @param {ChannelMemory} memory
 * @param {{ spinMs?: number, identity?: import('./identity.js').Identity }} options
 * @param {number} owner  the word of the end it opens
 */
function endOver(memory, { spinMs, identity }, owner){
    const words = new Int32Array(memory.buffer, memory.byteOffset,
        Math.floor(memory.byteLength / 4));
    const slots = words[SLOTS];
    const slotBytes = words[SLOT_BYTES];
    const stride = slotStride(slotBytes);
    // Memory that is no channel would be read as one of no slots, whose
    // every call waits for room for ever, or slots past its end.
    if (words.length < HEADER_WORDS || words[LAYOUT] !== CHANNEL_LAYOUT || !(slots >= 1)
        || (slots & (slots - 1)) !== 0 || !(slotBytes >= 0)
        || memory.byteLength < HEADER_WORDS * 4 + 2 * slots * stride)
    {
        throw new WrongLayout('channel');
    }
    /** What a server of this channel in this thread is found by (`serveHere`). */
    const number = String(numberOf(words, NUMBER));
    /** This opening's end, once it took it (`take`): its last step at open. */
    /** @type {ReturnType<typeof openEnd> | null} */
    let guard = null;
    /** The spin of this end's waits, one that learns: up to `spinMs` where asked. */
    const spin = createSpin(spinMs);
    const bytes = memory;
    const requests = HEADER_WORDS * 4;
    const answers = requests + slots * stride;

    /**
     * The `n`th slot of a side, its bytes as written, read in place.
     *
     * @param {number} base @param {number} n
     */
    const slotAt = (base, n)=>{
        const slot = n & (slots - 1);
        const at = base + slot * stride;
        const length = words[at / 4];
        // A view a slot, made again only when its length changes: a call
        // makes no garbage of its own on either side.
        const views = base === requests ? requestViews : answerViews;
        let view = views[slot];
        if (view === undefined || view.length !== length)
        {
            view = bytes.subarray(at + 4, at + 4 + length);
            views[slot] = view;
        }
        return view;
    };
    /** @type {Uint8Array[]} */
    const requestViews = [];
    /** @type {Uint8Array[]} */
    const answerViews = [];

    /**
     * Writes the `n`th slot of a side.
     *
     * @param {number} base @param {number} n @param {ArrayLike<number>} message
     */
    const writeSlot = (base, n, message)=>{
        // The bytes as long as they are now, which is what is copied.
        const taken = bytesOf(message, 'channel');
        const length = taken.length;
        if (length > slotBytes)
        {
            throw new RangeError(`channel: ${length} bytes, a slot holds ${slotBytes}`);
        }
        const at = base + (n & (slots - 1)) * stride;
        bytes.set(taken, at + 4);
        words[at / 4] = length;
    };

    /**
     * Writes the `n`th answer as a failure: its length word is the
     * complement of the length of what is said of it, as much as a slot holds.
     *
     * @param {number} n @param {unknown} failure
     */
    const writeFailure = (n, failure)=>{
        const at = answers + (n & (slots - 1)) * stride;
        words[at / 4] = ~writeText(bytes, at + 4, sayFailure(failure), at + 4 + slotBytes);
    };

    /**
     * What is said of the failure the `n`th answer is, or null where it is an answer.
     *
     * @param {number} n
     */
    const failureAt = n=>{
        const at = answers + (n & (slots - 1)) * stride;
        const word = words[at / 4];
        return word < 0 ? readText(bytes, at + 4, ~word) : null;
    };

    /** The memory's words, where the serving side may sleep on one: made at the first need. */
    let whole = /** @type {Int32Array | null} */ (null);
    /**
     * Publishes a count and rings the other side if it said it sleeps: a request wakes the
     * serving side's thread out of a wait for something else too.
     *
     * @param {number} counter @param {number} value @param {number} sleeps
     */
    const publish = (counter, value, sleeps)=>{
        publishWord(words, counter, value, sleeps, bellOf(counter));
        if (counter === ASKED && Atomics.load(words, SLEEPS_ON) !== 0)
        {
            wakeAsleep(words, SLEEPS_ON, whole ??= new Int32Array(words.buffer, 0,
                Math.floor(words.buffer.byteLength / 4)));
        }
    };

    /**
     * Blocks until `counter` is no longer `seen`, the channel closes or the
     * deadline passes: true when it moved.
     *
     * @param {number} counter @param {number} seen @param {number} sleeps @param {number} deadline
     */
    const waitFor = (counter, seen, sleeps, deadline)=>{
        const end = waitWord(words, counter, seen, sleeps, deadline, spin, CLOSED, bellOf(counter));
        if (end === 'closed')
        {
            throw new ChannelClosed();
        }
        return end !== 'timed-out';
    };

    /**
     * waitFor without blocking the thread: what a thread with an event loop
     * to keep, a page's own above all, waits with.
     *
     * `quit.over` is told how it ended, and answers what the wait does.
     *
     * @param {number} counter @param {number} seen @param {number} sleeps @param {number} deadline
     * @param {import('./bell.js').WaitQuit} quit
     */
    const waitForAsync = (counter, seen, sleeps, deadline, quit)=>waitWordAsync(words, counter,
        seen, sleeps, deadline, CLOSED, bellOf(counter), quit);

    let closedHere = false;
    return {
        words, number, here: serverLook(number), requests, answers, slots, slotBytes, slotAt,
        writeSlot, writeFailure, failureAt, publish,
        waitFor, waitForAsync,
        /** What this end's blocking waits learnt of their spin. */
        spin,
        /** The end taken for this opening, its last step: a refused open holds nothing. */
        take(){
            guard = openEnd(words, owner, OPENINGS, identity,
                `channel: its ${owner === CLIENT_OWNER ? 'asking' : 'serving'} end`);
        },
        /**
         * Inside a call that reads or writes this end's slots: a thread said gone,
         * or an end taken over, is refused before its first store (`openEnd`).
         */
        enter(){
            guard?.enter();
        },
        leave(){
            guard?.leave();
        },
        /** A call's first look: a zombie's call is refused before anything of it is kept. */
        check(){
            if (closedHere)
            {
                throw new ChannelClosed();
            }
            guard?.check();
        },
        /**
         * Ends the channel for both sides: every wait on it ends with
         * ChannelClosed. The bells are moved, not only notified: a wait that
         * looked at the closed word just before the close and sleeps just
         * after finds its bell moved and returns. An end taken over by another
         * opening closes nothing: the channel is the new opening's.
         */
        close(){
            if (closedHere || guard !== null && !guard.holds())
            {
                return false;
            }
            closedHere = true;
            if (owner === SERVER_OWNER)
            {
                guard?.release();
            }
            Atomics.store(words, CLOSED, 1);
            for (const bell of BELLS)
            {
                Atomics.add(words, bell, 1);
                Atomics.notify(words, bell);
            }
            return true;
        },
        owns: ()=>guard?.holds(),
        closed: ()=>closedHere || Atomics.load(words, CLOSED) !== 0,
    };
}

/**
 * @template T
 * @typedef {(answer: Uint8Array) => T} ReadAnswer
 *     reads an answer where it lies: the view is valid only inside the call
 */

/**
 * The asking side of a channel.
 *
 * @param {ChannelMemory} memory
 * @param {{ spinMs?: number, unsentLimit?: number,
 *     identity?: import('./identity.js').Identity }} [options]  `identity`: the opening
 *     thread's; an end is open once at a time, and one held by an identity said gone is taken
 *     over by the next opening, the answers owed to its requests dropped. `unsentLimit`:
 *     the bytes of calls held unsent - copied into the queue while every slot
 *     is out, each as it will take a slot (its length word and its bytes to a
 *     whole word, so a call of no bytes counts) - past which a new call is
 *     refused, as a Link side's records (sixteen times the channel's slots by
 *     default, as a Link side's is sixteen times its ring; `Infinity` for no bound)
 */
export function openClient(memory, options = {}){
    const end = endOver(memory, options, CLIENT_OWNER);
    const { words, slots, slotBytes } = end;
    const unsentLimit = options.unsentLimit ?? UNSENT_SLOTS * slots * slotStride(slotBytes);
    /**
     * A request's bytes, once it is one a slot holds: refused before it is
     * copied, queued or waits for room, by every way of asking.
     *
     * @param {Uint8Array | ArrayLike<number>} message
     */
    const sendable = message=>{
        const bytes = bytesOf(message, 'channel');
        if (bytes.length > slotBytes)
        {
            throw new RangeError(`channel: ${bytes.length} bytes, a slot holds ${slotBytes}`);
        }
        return bytes;
    };
    checkBound('channel', 'unsentLimit', unsentLimit);
    if (end.closed())
    {
        throw new ChannelClosed();
    }
    end.take();
    if (options.identity)
    {
        publishUntilClosed(words, -options.identity.id);
    }
    /** Requests this side wrote, and answers it read. */
    let asked = Atomics.load(words, ASKED);
    let read = Atomics.load(words, READ);
    /**
     * Who takes each answer still out, in the order the requests went: a
     * ring of as many as there are slots (no more requests are out), from
     * `first`, `takers` of them, each a reader and its promise's two ends.
     * Kept for the channel's life, not a record a call: a dropped ask's
     * reader is null.
     *
     * @type {(ReadAnswer<any> | null)[]}
     */
    const readers = new Array(slots).fill(null);
    /** @type {((value: any) => void)[]} */
    const resolves = new Array(slots).fill(IGNORED);
    /** @type {((reason: any) => void)[]} */
    const rejects = new Array(slots).fill(IGNORED);
    /** The deadline of each timed answer, by slot: cleared when the answer is taken. */
    const timers = createTimers();
    let first = 0;
    let takers = 0;
    /** Whether the pump of answers runs (`pump`). */
    let pumping = false;
    let retiring = false;
    // The pump may still wake and decrement CLIENT_SLEEPS after CLOSED is visible.
    const finish = ()=>{
        if (retiring && !pumping && asking === 0)
        {
            retiring = false;
            if (end.owns())
            {
                Atomics.store(words, FINISHED, 1);
                Atomics.notify(words, FINISHED);
            }
        }
    };

    /**
     * A taker for the request just sent, last in the ring: its slot.
     *
     * @param {ReadAnswer<any> | null} reader
     * @param {(value: any) => void} resolve @param {(reason: any) => void} reject
     */
    const addTaker = (reader, resolve, reject)=>{
        const at = (first + takers) & (slots - 1);
        readers[at] = reader;
        resolves[at] = resolve;
        rejects[at] = reject;
        takers++;
        return at;
    };
    // Requests an asking end opened before this one sent, their answers not
    // read: theirs, read and dropped, never handed to a call of this one.
    for (let owed = (asked - read) >>> 0; owed > 0; owed--)
    {
        addTaker(null, IGNORED, IGNORED);
    }
    /** The reader the next call's promise is made for (`parkCall`), and the slot it took.
     * @type {ReadAnswer<any>} */
    let parking = copy;
    let parkedAt = 0;
    /**
     * The executor of every call's promise: one function, not a closure a call.
     *
     * @param {(value: any) => void} resolve @param {(reason: any) => void} reject
     */
    const parkCall = (resolve, reject)=>{
        parkedAt = addTaker(parking, resolve, reject);
    };

    /** An answer is being read: a request made from inside its reading would take its slot. */
    let reading = false;

    /**
     * Reads the next answer in place with `readAnswer` and frees its slot:
     * what `readAnswer` returned; throws what it threw, or `ChannelFailed`.
     *
     * @template T @param {ReadAnswer<T>} readAnswer @returns {T}
     */
    const readNextIn = readAnswer=>{
        reading = true;
        try
        {
            const failure = end.failureAt(read);
            if (failure !== null)
            {
                throw new ChannelFailed(failure);
            }
            return readAnswer(end.slotAt(end.answers, read));
        }
        finally
        {
            reading = false;
            read = (read + 1) | 0;
            Atomics.store(words, READ, read);
        }
    };

    /**
     * `readNextIn` inside this end (`end.enter`): a zombie reads no answer.
     *
     * @template T @param {ReadAnswer<T>} readAnswer @returns {T}
     */
    const readNext = readAnswer=>{
        end.enter();
        try
        {
            return readNextIn(readAnswer);
        }
        finally
        {
            end.leave();
        }
    };

    /** Hands the next answer, read in place, to whoever asked for it. */
    const takeAnswer = ()=>{
        const at = first;
        timers.clear(at);
        const reader = readers[at] ?? DROPPED;
        const resolve = resolves[at];
        const reject = rejects[at];
        readers[at] = null;
        resolves[at] = IGNORED;
        rejects[at] = IGNORED;
        first = (first + 1) & (slots - 1);
        takers--;
        let value;
        try
        {
            value = readNext(reader);
        }
        catch (e){
            reject(e);
            return;
        }
        resolve(value);
    };

    const notReading = ()=>{
        if (reading)
        {
            throw new Error('channel: asked from inside the reading of an answer');
        }
    };

    /**
     * An ask that ran out of time.
     *
     * @param {number | undefined} timeoutMs @returns {never}
     */
    const noAnswer = timeoutMs=>{
        throw new ChannelNotAnswered('ask', timeoutMs);
    };

    /**
     * A taker's time runs out: its answer, if one comes, is read by nobody
     * (the taker stays, so the answers after it keep their places), and its
     * promise fails as not answered.
     *
     * @param {number} at @param {number} deadline @param {number | undefined} timeoutMs
     */
    const armAnswer = (at, deadline, timeoutMs)=>{
        const reject = rejects[at];
        timers.arm(at, deadline, ()=>{
            // Taken meanwhile: its promise is settled.
            if (rejects[at] !== reject)
            {
                return;
            }
            readers[at] = null;
            resolves[at] = IGNORED;
            rejects[at] = IGNORED;
            reject(new ChannelNotAnswered('call', timeoutMs));
        });
    };

    /** @param {ArrayLike<number>} message */
    const sendIn = message=>{
        // A closed channel takes no request: one published after the close
        // would still be read by the serving side, answered to nobody.
        if (end.closed())
        {
            throw new ChannelClosed();
        }
        end.writeSlot(end.requests, asked, message);
        asked = (asked + 1) | 0;
        end.publish(ASKED, asked, SERVER_SLEEPS);
    };
    /** `sendIn` inside this end: a zombie writes no request. @param {ArrayLike<number>} message */
    const send = message=>{
        end.enter();
        try
        {
            sendIn(message);
        }
        finally
        {
            end.leave();
        }
    };

    /**
     * Answers already written, handed to their takers; then a sleep on the
     * answers' word while any are out, and the same again when it ends. A
     * loop of callbacks made once, not an async function a call: a call made
     * one, its catch and its finally, and each wait two more promises of its
     * own, where now a wait is its sleep and the one reaction to it.
     */
    const pump = ()=>{
        try
        {
            for (;;)
            {
                while (takers > 0 && Atomics.load(words, ANSWERED) !== read)
                {
                    takeAnswer();
                }
                sendQueued();
                if (takers === 0)
                {
                    pumping = false;
                    finish();
                    return;
                }
                const sleep = lookAsync(words, ANSWERED, read, CLIENT_SLEEPS, Infinity, CLOSED,
                    CLIENT_BELL);
                if (typeof sleep !== 'string')
                {
                    sleep.then(pumpWoke);
                    return;
                }
                if (sleep === 'closed')
                {
                    throw new ChannelClosed();
                }
            }
        }
        catch (e){
            // Every answer still out fails with the pump: a closed channel
            // answers none of them.
            pumping = false;
            for (const { timer, reject } of queued.takeAll())
            {
                timer?.clear();
                reject(e);
            }
            queuedHeld = 0;
            while (takers > 0)
            {
                timers.clear(first);
                const reject = rejects[first];
                readers[first] = null;
                resolves[first] = IGNORED;
                rejects[first] = IGNORED;
                first = (first + 1) & (slots - 1);
                takers--;
                reject(e);
            }
            finish();
        }
    };
    const pumpWoke = ()=>{
        awake(words, CLIENT_SLEEPS);
        pump();
    };
    const startPump = ()=>{
        if (!pumping)
        {
            pumping = true;
            pump();
        }
    };

    /**
     * A call with room for its request: sent, and answered when its answer
     * comes (`pump`), or refused as not answered once its time runs out.
     *
     * @template T @param {ArrayLike<number>} message @param {ReadAnswer<T>} readAnswer
     * @param {number} deadline @param {number | undefined} timeoutMs
     * @returns {Promise<T>}
     */
    const callNow = (message, readAnswer, deadline, timeoutMs)=>{
        send(message);
        parking = readAnswer;
        const answered = new Promise(parkCall);
        parking = copy;
        if (deadline !== Infinity)
        {
            armAnswer(parkedAt, deadline, timeoutMs);
        }
        startPump();
        return answered;
    };

    /**
     * Calls that came with no room for them, in order, each with a copy of
     * its request and its time: sent as answers free slots, before any
     * request made after them, so a call is never overtaken by a later call
     * or ask; one whose time runs out first is taken back unsent.
     *
     * A call whose time runs out leaves it by its ticket (`queue.js`).
     *
     * @type {ReturnType<typeof createQueue<{ message: Uint8Array, reader: ReadAnswer<any>,
     *     resolve: (value: any) => void, reject: (reason: any) => void, deadline: number,
     *     timeoutMs: number | undefined, timer: ({ clear: () => void } | null) }>>}
     */
    const queued = createQueue();
    /**
     * The bytes the queue's copies will take in slots (`slotStride`), so that
     * a call of no bytes is held too: what `unsentLimit` bounds.
     */
    let queuedHeld = 0;
    const sendQueued = ()=>{
        while (queued.length > 0 && (asked - read) >>> 0 < slots)
        {
            // Taken off the queue once sent: one the channel refused stays to be
            // failed with the rest.
            const { message, reader, resolve, reject, deadline, timeoutMs, timer
            } = /** @type {NonNullable<ReturnType<typeof queued.peek>>} */ (queued.peek());
            // The timer is a wake-up, not the decision: a call whose time ran
            // out while the event loop was held must not be written now.
            if (deadline !== Infinity && performance.now() >= deadline)
            {
                queued.shift();
                queuedHeld -= slotStride(message.length);
                timer?.clear();
                reject(new ChannelNotSent('call', `no room in ${timeoutMs} ms`));
                continue;
            }
            send(message);
            queued.shift();
            queuedHeld -= slotStride(message.length);
            timer?.clear();
            const at = addTaker(reader, resolve, reject);
            if (deadline !== Infinity)
            {
                armAnswer(at, deadline, timeoutMs);
            }
        }
    };

    let asking = 0;
    /** @template T @param {ArrayLike<number>} message @param {ReadAnswer<T>} readAnswer
     * @param {number | undefined} timeoutMs @returns {T} */
    const askNow = (message, readAnswer, timeoutMs)=>{
        end.check();
        notReading();
        const deadline = deadlineOf(timeoutMs);
        // Making room runs readers and a server of this thread, which may
        // write the caller's bytes again (a client reusing one scratch):
        // the request is the channel's own before it waits.
        let request = sendable(message);
        if (queued.length > 0 || (asked - read) >>> 0 >= slots)
        {
            request = Uint8Array.from(request);
        }
        for (sendQueued(); queued.length > 0 || (asked - read) >>> 0 >= slots; sendQueued())
        {
            // A server of this thread waiting in `serveAsync` makes room only here.
            if (Atomics.load(words, ANSWERED) === read && servedHere(end.here) <= 0
                && Atomics.load(words, ANSWERED) === read
                && !end.waitFor(ANSWERED, read, CLIENT_SLEEPS, deadline))
            {
                throw new ChannelNotSent('ask', `no room in ${timeoutMs} ms`);
            }
            takeAnswer();
            // As a queued call's: the room is the wake-up, the time decides.
            // Taking an answer runs its reader, which may outlast the ask's time.
            if (performance.now() >= deadline)
            {
                throw new ChannelNotSent('ask', `no room in ${timeoutMs} ms`);
            }
        }
        // Sent before it waits: a request refused leaves nothing behind.
        send(request);
        // A server of this thread waiting in `serveAsync` can answer only here.
        servedHere(end.here);
        try
        {
            // Calls out before it are answered first: hand them theirs.
            while (takers > 0)
            {
                if (Atomics.load(words, ANSWERED) === read
                    && !end.waitFor(ANSWERED, read, CLIENT_SLEEPS, deadline))
                {
                    noAnswer(timeoutMs);
                }
                takeAnswer();
            }
            if (Atomics.load(words, ANSWERED) === read
                && !end.waitFor(ANSWERED, read, CLIENT_SLEEPS, deadline))
            {
                noAnswer(timeoutMs);
            }
        }
        catch (e){
            // Out of time, closed, or a wait this thread may not make (a
            // page's own): the request is out, and its answer, if the
            // serving side writes one (it answers what was asked before a
            // close), goes to nobody. Every request out has a taker: one
            // without would leave the next answer taken by nobody's reader.
            addTaker(null, IGNORED, IGNORED);
            throw e;
        }
        return readNext(readAnswer);
    };

    return {
        /**
         * Asks and blocks for the answer, read in place by `readAnswer` (a
         * copy by default): for a thread that may block (a worker, never a
         * page's own thread). Answers to earlier `call`s reached on the way
         * are handed to them.
         *
         * @template [T=Uint8Array]
         * @param {ArrayLike<number>} message
         * @param {{ read?: ReadAnswer<T>, timeoutMs?: number }} [options]
         * @returns {T}
         */
        ask(message, { read: readAnswer = /** @type {any} */ (copy), timeoutMs } = {}){
            asking++;
            try
            {
                return askNow(message, readAnswer, timeoutMs);
            }
            finally
            {
                asking--;
                if (retiring)
                {
                    finish();
                }
            }
        },

        /**
         * Asks without blocking: the answer, read in place by `readAnswer` (a
         * copy by default), when it comes. As many may be out at once as the
         * channel has slots; one more waits for room first. `timeoutMs` is
         * the call's in all: its wait for a slot, its send, and its wait for
         * the answer. One whose time runs out before its request went is
         * `ChannelNotSent`; one that went and was not answered in time fails
         * as not answered, its answer read by nobody.
         *
         * @template [T=Uint8Array]
         * @param {ArrayLike<number>} message
         * @param {{ read?: ReadAnswer<T>, timeoutMs?: number }} [callOptions]
         * @returns {Promise<T>}
         */
        call(message, callOptions){
            // What fails here rejects, as an async function's would: the
            // call itself is not one, so that a call with room makes its
            // answer's promise and nothing else.
            try
            {
                end.check();
                notReading();
                const readAnswer = /** @type {ReadAnswer<T>} */ (callOptions?.read ?? copy);
                const timeoutMs = callOptions?.timeoutMs;
                const deadline = deadlineOf(timeoutMs);
                if (queued.length === 0 && (asked - read) >>> 0 < slots)
                {
                    return callNow(message, readAnswer, deadline, timeoutMs);
                }
                if (end.closed())
                {
                    throw new ChannelClosed();
                }
                // As a Link side's: one holding its bound already refuses the
                // next call, before it is copied, and the one call that
                // crosses it is kept whole.
                if (queuedHeld >= unsentLimit)
                {
                    throw new ChannelNotSent('call', `${queuedHeld} bytes wait for a slot already,`
                        + ` the ${unsentLimit} this client admits`);
                }
                const copied = Uint8Array.from(sendable(message));
                /** @type {NonNullable<ReturnType<typeof queued.peek>>} */
                const waiting = { message: copied, reader: readAnswer, resolve: IGNORED,
                    reject: IGNORED,
                    deadline, timeoutMs, timer: null };
                const answered = new Promise((resolve, reject)=>{
                    waiting.resolve = resolve;
                    waiting.reject = reject;
                });
                queuedHeld += slotStride(copied.length);
                const ticket = queued.push(waiting);
                if (deadline !== Infinity)
                {
                    waiting.timer = timerAt(deadline, ()=>{
                        if (queued.remove(ticket) === undefined)
                        {
                            // Sent meanwhile: its taker's own time decides.
                            return;
                        }
                        queuedHeld -= slotStride(waiting.message.length);
                        waiting.timer = null;
                        waiting.reject(new ChannelNotSent('call', `no room in ${timeoutMs} ms`));
                    });
                }
                startPump();
                return answered;
            }
            catch (e){
                return Promise.reject(e);
            }
        },

        /** Requests out, not answered yet. */
        out: ()=>takers,
        /** What this side's blocking waits learnt of their spin, for diagnostics. */
        spin: end.spin,
        close(){
            if (end.close())
            {
                retiring = true;
                // A synchronous ask can close from its reader or a local server.
                finish();
            }
        },
        closed: end.closed,
    };
}

/** @param {Uint8Array} bytes */
const copy = bytes=>bytes.slice();

/** How the answer of an ask that gave up waiting for it is read: not at all. */
const DROPPED = ()=>undefined;
/** Where the answer of an ask that gave up waiting for it goes: nowhere. */
const IGNORED = ()=>{};

/**
 * @typedef {(request: Uint8Array) => ArrayLike<number> | undefined | void} Handler
 *     answers a request read in place (valid only inside the call); nothing is
 *     an empty answer
 */

/**
 * The serving side of a channel.
 *
 * @param {ChannelMemory} memory
 * @param {{ spinMs?: number, identity?: import('./identity.js').Identity }} [options]
 *     `identity`: the opening thread's; an end is open once at a time, and one held by an
 *     identity said gone is taken over by the next opening
 */
export function openServer(memory, options = {}){
    const end = endOver(memory, options, SERVER_OWNER);
    end.take();
    const { words } = end;
    const untell = tellSleeps(words, SLEEPS_ON);
    let taken = Atomics.load(words, TAKEN);
    // A serving end opened anew after one that wrote an answer and did not say
    // so: said now, or its asker would wait for it for ever.
    if (Atomics.load(words, ANSWERED) !== taken)
    {
        end.publish(ANSWERED, taken, CLIENT_SLEEPS);
    }
    /** A handler runs: a serve from inside it would answer its request twice. */
    let serving = false;

    /**
     * Answers every request written, in order: how many. A handler that
     * throws, or answers more than a slot holds, answers its request with
     * the failure (`ChannelFailed` on the asking side), and the next is
     * answered.
     *
     * @param {Handler} handler
     */
    const answerAllIn = handler=>{
        if (serving)
        {
            throw new Error('channel: served from inside its own handler');
        }
        serving = true;
        let answered = 0;
        try
        {
            while (Atomics.load(words, ASKED) !== taken)
            {
                try
                {
                    end.writeSlot(end.answers, taken, handler(end.slotAt(end.requests,
                        taken)) ?? EMPTY);
                }
                catch (e){
                    end.writeFailure(taken, e);
                }
                taken = (taken + 1) | 0;
                // The request's slot is free before its answer is seen: the asking
                // side writes its next request there only after reading the answer.
                Atomics.store(words, TAKEN, taken);
                end.publish(ANSWERED, taken, CLIENT_SLEEPS);
                answered++;
            }
        }
        finally
        {
            serving = false;
        }
        return answered;
    };
    /** `answerAllIn` inside this end: a zombie answers nothing. @param {Handler} handler */
    const answerAll = handler=>{
        end.enter();
        try
        {
            return answerAllIn(handler);
        }
        finally
        {
            end.leave();
        }
    };

    /**
     * A serve on the event loop asleep: its handler, null once it is over, and `over`, what it
     * answers as its wait ends. One is kept and used again, so a serve that sleeps makes its
     * sleep and its answer's promise alone.
     *
     * @typedef {import('./bell.js').WaitQuit & { handler: Handler | null }} WaitingServe
     */
    /** @returns {WaitingServe} */
    const newServe = ()=>{
        /** @type {WaitingServe} */
        const serve = { asleep: false, ended: false, handler: null, over: how=>{
            const handler = /** @type {Handler} */ (serve.handler);
            serve.handler = null;
            spareServe = serve;
            waitingServe = waitingServe === serve ? null : waitingServe;
            if (how === 'closed')
            {
                throw new ChannelClosed();
            }
            return how === 'timed-out' ? 0 : answerAll(handler);
        } };
        return serve;
    };
    /** @type {WaitingServe | null} */
    let spareServe = null;
    /** The serve asleep now, which a blocking call of this thread has answer in place. */
    /** @type {WaitingServe | null} */
    let waitingServe = null;
    /** What such a call finds this server by, from its first sleep to its close. */
    const serveInPlace = ()=>(waitingServe === null ? 0
        : answerAll(/** @type {Handler} */ (waitingServe.handler)));
    /** @type {(() => void) | null} */
    let withdraw = null;
    const close = ()=>{
        // First: once closed, the memory may be another's.
        untell();
        if (end.close())
        {
            withdraw?.();
            withdraw = null;
            publishUntilClosed(words, 2);
        }
    };

    return {
        /** The bytes an answer holds at most: a slot's (`createChannel`'s `slotBytes`). */
        slotBytes: end.slotBytes,

        /**
         * Answers every request waiting; with none, blocks for one first (up to
         * `timeoutMs`): for a thread that may block. How many it answered.
         *
         * @param {Handler} handler @param {{ timeoutMs?: number }} [options]
         */
        serve(handler, { timeoutMs } = {}){
            if (Atomics.load(words, ASKED) === taken
                && !end.waitFor(ASKED, taken, SERVER_SLEEPS, deadlineOf(timeoutMs)))
            {
                return 0;
            }
            return answerAll(handler);
        },

        /**
         * serve without blocking the thread: waits for a request on the event
         * loop.
         *
         * @param {Handler} handler @param {{ timeoutMs?: number }} [serveOptions]
         * @returns {Promise<number>}
         */
        serveAsync(handler, serveOptions){
            // Not an async function, as `call`: a serve with requests waiting
            // makes its answer's promise and nothing else.
            try
            {
                if (Atomics.load(words, ASKED) !== taken)
                {
                    return Promise.resolve(answerAll(handler));
                }
                // The deadline first: a time that is no time throws before a
                // serve here is left waiting with no wait to end it.
                const deadline = deadlineOf(serveOptions?.timeoutMs);
                withdraw ??= serveHere(end.number, serveInPlace);
                const serve = spareServe ?? newServe();
                spareServe = null;
                serve.ended = false;
                serve.handler = handler;
                waitingServe = serve;
                return /** @type {Promise<any>} */ (end.waitForAsync(ASKED, taken, SERVER_SLEEPS,
                    deadline, serve));
            }
            catch (e){
                return Promise.reject(e);
            }
        },

        /** Requests written and not answered yet. */
        waiting: ()=>(Atomics.load(words, ASKED) - taken) >>> 0,
        /** What this side's blocking waits learnt of their spin, for diagnostics. */
        spin: end.spin,
        close,
        /**
         * After serving has stopped, wait for the client to finish closing before
         * reusing the channel memory. False if this server cancelled the wait. True closes this
         * end too, where the client alone closed: this thread's waits said where they sleep in the
         * memory for as long as the server was not collected, over what another had put there.
         */
        async clientFinished(){
            for (;;)
            {
                const seen = Atomics.load(words, FINISHED);
                if (seen === 1)
                {
                    close();
                    return true;
                }
                if (seen === 2)
                {
                    // A server-first close cancelled the wait. The owner
                    // word still names a client that may since have died.
                    const owner = Atomics.load(words, CLIENT_OWNER);
                    if (owner > 0 && options.identity?.identities.freed(owner)
                        && Atomics.compareExchange(words, CLIENT_OWNER, owner, RETIRED) === owner)
                    {
                        Atomics.store(words, FINISHED, 1);
                        Atomics.notify(words, FINISHED);
                        close();
                        return true;
                    }
                    return Atomics.load(words, FINISHED) === 1;
                }
                const gone = seen < 0 && options.identity?.identities.waitFreed(-seen);
                if (!gone)
                {
                    await waitWordAsync(words, FINISHED, seen, SERVER_SLEEPS);
                    continue;
                }
                const quit = { asleep: false, ended: false };
                try
                {
                    const moved = waitWordAsync(words, FINISHED, seen, SERVER_SLEEPS,
                        Infinity, -1, FINISHED, quit);
                    if (await Promise.race([moved, gone.promise]) === true
                        && Atomics.load(words, FINISHED) === seen
                        && Atomics.compareExchange(words, CLIENT_OWNER, -seen, RETIRED) === -seen)
                    {
                        // This opening won against takeover. No other client
                        // can enter while the closed range awaits reuse.
                        end.close();
                        Atomics.compareExchange(words, FINISHED, seen, 1);
                        Atomics.notify(words, FINISHED);
                    }
                }
                finally
                {
                    gone.cancel();
                    if (quit.asleep && !quit.ended)
                    {
                        quit.ended = true;
                        Atomics.notify(words, FINISHED);
                        awake(words, SERVER_SLEEPS);
                    }
                }
            }
        },
        closed: end.closed,
    };
}

const EMPTY = new Uint8Array(0);
