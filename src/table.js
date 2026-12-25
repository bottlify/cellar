/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Numbers one thread stores where they change and any thread reads when it
 * likes: counters, a row per worker, a ring of the last frames. Rows of
 * columns named once when the memory is made, and two counts: the rows that
 * carry something, and the rows ever taken from the ring.
 *
 * A cell is an integer within 2^53 either way, a 64-bit word stored and
 * loaded through `Atomics`; a fraction goes in units its column's name says
 * (nanoseconds, parts per million), rounded. An atomic access of a
 * `BigInt64Array` element is read whole by the standard, where a plain one
 * is not (ECMA-262 `IsNoTearConfiguration`), and two 32-bit words with a
 * check between them are not whole either: a writer that stores twice
 * between a reader's looks and leaves the high word as it was (-1, 5, -3)
 * hands it a value no write made, whatever version a finite word counts. A
 * row is not read whole. The counts are atomic: a row filled before a count
 * was published is seen filled by a reader that read that count.
 *
 * A local table has one thread for all access, including reads. Only
 * there may ordinary cells be read and written in halves, without a BigInt.
 * Its shape carries that contract even where placed in a shared arena.
 *
 * A counting column (`counting`) only grows: it is added to by an amount not
 * below zero and never set, as a count of bytes or of calls is at every
 * call. Its cell is two Uint32 words, low and high, with no BigInt made: an
 * add that does not carry is one plain store of the low word, read whole by
 * the standard; one that carries marks the high word busy, then stores the
 * low word and the next high through `Atomics`; a reader takes high, low,
 * high until the two highs are the same word and not busy. The high word
 * only grows, so the same word seen twice is a high part written once, never
 * one gone and come back.
 *
 * A table of slots (`slots: true`) is the same rows claimed by any thread:
 * each row has a word of its own, its generation and whether it is free,
 * being claimed or held, changed only by compare-and-swap. A claim takes a
 * free row and a new generation, writes the row's `type` and `owner` (its
 * first two columns) and the rest as zeros, and only then marks it held; its
 * holder is the row's one writer until it releases it. A handle names the row
 * and the generation (`generation * rows + row`), so a handle kept past its
 * release, the row claimed again, is refused (ABA). The counts are the rows
 * held and the claims ever made, where the next claim starts looking.
 */

import { WrongLayout, alignUp, joinWords, placeIn } from './bytes.js';
import { setOwn } from './codec.js';

const USED = 0;
const WRITTEN = 1;
/** What the words mean (`TABLE_LAYOUT`), then the shape made: memory of another is refused. */
const LAYOUT = 2;
const ROWS = 3;
const WIDTH = 4;
const SHAPE = 5;
const SLOTS = 1;
const LOCAL = 2;
/**
 * A ring's place, apart from the count of rows written (which wraps at 32
 * bits): the row `advance` takes next, and whether it went round once, so
 * the place and the rows in use hold however long it runs.
 */
const NEXT = 6;
const LAPPED = 7;
/**
 * The columns' names and which of them count, as one word (`namesWord`): an
 * opening that names them otherwise - another order, another name, a slot
 * table's `type` and `owner` given again - would read every cell under the
 * wrong name, so it is refused.
 */
const NAMES = 8;
/** A line, a whole number of cells: they are 64-bit. */
const HEADER_BYTES = 64;
const TABLE_LAYOUT = 0x54424c03;
/** The most a cell holds either way of zero: every integer up to it is exact. */
const MOST = 2 ** 53;
/** A counting cell's high word at 2^53: its low word 0 then. */
const HIGH_MOST = MOST / 2 ** 32;
const HIGH_LEAST = -HIGH_MOST;
/** A counting cell's high word while its writer is between its words: no count within 2^53 has it. */
const BUSY = 0x40000000;
/** How long a reader looks at a counting cell whose words never agree before it says so. */
const STUCK_MS = 1000;
/** A slot's word: its generation above, its state in the two bits below. */
const FREE = 0;
const CLAIMING = 1;
const HELD = 2;
/** Generations run 1 to this and round again: a handle stays within 2^53 for `MAX_SLOTS` rows. */
const MAX_GENERATION = (1 << 29) - 1;
const MAX_SLOTS = 1 << 24;

/**
 * What a reader opens. Only shared tables may be passed to another thread.
 *
 * @typedef {{ buffer: SharedArrayBuffer, at?: number, rows: number, columns: string[],
 *     slots?: boolean, local?: boolean, counting?: string[] }} TableMemory
 *     `at` is the first byte in `buffer`, 0 for a buffer of its own
 */

/**
 * @typedef {Object} Table
 * @property {TableMemory} memory
 * @property {number} rows
 * @property {number} width
 * @property {string[]} columns
 * @property {(row: number, column: number, value: number) => void} set
 * @property {(row: number, column: number, amount: number) => void} add
 * @property {(row: number, column: number) => number} get
 * @property {(count: number) => void} use      Publishes how many rows carry something.
 * @property {() => number} advance     Takes the next row of the ring; answers it.
 * @property {() => number} used
 * @property {() => number} written     Rows ever taken by `advance`.
 * @property {(row: number) => Record<string, number>} row
 * @property {() => Record<string, number>[]} all    The rows in use,
 *     oldest first once the ring lapped; a slot table's held rows.
 * @property {(type: number, owner: number) => number} claim   A slot table's: a free row held,
 *     its handle; -1 where none is free.
 * @property {(handle: number) => number} slot    The row a handle holds,
 *     -1 where it is released or never was.
 * @property {(handle: number) => boolean} release
 * @property {(owner: number) => number[]} owned    The handles an owner holds.
 * @property {(owner: number) => number} releaseOwner   Releases every row of an owner: how many.
 */

/**
 * The columns a table's rows hold: a table of slots `type` and `owner` before
 * `columns`, the one place they are added - `createTableMemory`, `tableBytes`
 * and `openTable` take the columns as given.
 *
 * @param {string[]} columns @param {boolean} slots
 */
const namedOf = (columns, slots)=>(slots ? ['type', 'owner', ...columns] : columns.slice());
/**
 * The names of a table's columns and which count, as a word: FNV-1a over each
 * name's UTF-16 units, a column's end, and a mark where it counts.
 *
 * @param {string[]} named @param {string[]} counting
 */
const namesWord = (named, counting)=>{
    let hash = 0x811c9dc5;
    /** @param {number} unit */
    const mix = unit=>{
        hash = Math.imul(hash ^ unit, 0x01000193);
    };
    for (const name of named)
    {
        for (let k = 0; k < name.length; k++)
        {
            mix(name.charCodeAt(k));
        }
        mix(counting.includes(name) ? 0x10001 : 0x10000);
    }
    return hash | 0;
};

/** @param {{ rows: number, columns: string[], slots?: boolean }} shape */
const shapeBytes = ({ rows, columns, slots = false })=>{
    const width = columns.length + (slots ? 2 : 0);
    return HEADER_BYTES + rows * width * 8 + (slots ? rows * 4 : 0);
};

/**
 * The bytes a table of `rows` of `columns` takes where it is placed
 * (`createTableMemory`'s `memory` and `at`).
 *
 * @param {{ rows: number, columns: string[], slots?: boolean }} shape
 */
export const tableBytes = shape=>alignUp(shapeBytes(shape), 64);

/**
 * The memory of a new table: at byte `at` of `memory` (a range of one shared
 * memory, `tableBytes` long, as every primitive is placed), or in a buffer of
 * its own.
 *
 * @param {{ rows: number, columns: string[], slots?: boolean, local?: boolean, counting?: string[],
 *     memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }} shape
 *     `local`: the caller keeps all access, reads too, on one thread
 *     `slots`: rows claimed by any thread, `type` and `owner` columns before `columns`;
 *     `counting`: the columns that only grow, by `add` of an amount not below zero
 * @returns {TableMemory}
 */
export function createTableMemory({ rows, columns, slots = false, local = false, counting = [],
    memory, at })
{
    const named = namedOf(columns, slots);
    if (!Number.isInteger(rows) || rows < 1 || named.length < 1 || (slots && rows > MAX_SLOTS))
    {
        throw new RangeError(`table: ${rows} rows of ${columns.length} columns`);
    }
    const unknown = counting.find(name=>!columns.includes(name));
    if (unknown !== undefined)
    {
        throw new RangeError(`table: no column ${unknown} to count`);
    }
    const shape = { rows, columns, slots };
    const place = placeIn('table', { memory, at },
        memory === undefined ? shapeBytes(shape) : tableBytes(shape));
    new Int32Array(place.buffer, place.at, NAMES + 1).set([0, 0, TABLE_LAYOUT, rows,
        named.length, (slots ? SLOTS : 0) | (local ? LOCAL : 0), 0, 0, namesWord(named, counting)]);
    return { buffer: place.buffer, ...(place.at !== 0 ? { at: place.at } : {}), rows,
        columns: columns.slice(), ...(slots ? { slots } : {}), ...(local ? { local } : {}),
        ...(counting.length > 0 ? { counting: counting.slice() } : {}) };
}

/**
 * @param {TableMemory} memory
 * @returns {Table}
 */
export function openTable(memory){
    const { buffer, at: base = 0, rows, slots = false, local = false, counting = [] } = memory;
    const columns = namedOf(memory.columns, slots);
    const width = columns.length;
    const head = new Int32Array(buffer, base, HEADER_BYTES / 4);
    if (head[LAYOUT] !== TABLE_LAYOUT || head[ROWS] !== rows || head[WIDTH] !== width
        || head[SHAPE] !== ((slots ? SLOTS : 0) | (local ? LOCAL : 0))
        || head[NAMES] !== namesWord(columns, counting))
    {
        throw new WrongLayout('table', { at: base, detail: `${rows} rows of ${width} columns`
            + ` (${columns.join(', ')}${counting.length > 0 ? `; counting ${counting.join(', ')}`
                : ''})${slots ? ' of slots' : ''} asked` });
    }
    const counts = new Int32Array(buffer, base, HEADER_BYTES / 4);
    const cells = new BigInt64Array(buffer, base + HEADER_BYTES, rows * width);
    /** The same cells as low and high words, for the counting columns. */
    const words = new Uint32Array(buffer, base + HEADER_BYTES, rows * width * 2);
    /** By column: whether it only grows. */
    const grows = Uint8Array.from(columns, name=>(counting.includes(name) ? 1 : 0));
    /** A slot table's words, a row each: generation and state. */
    const states = new Int32Array(buffer, base + HEADER_BYTES + cells.byteLength,
        slots ? rows : 0);
    /** A cell outside the table would be a neighbour's. @param {number} at @param {number} column */
    const cellOf = (at, column)=>{
        if ((at >>> 0) !== at || at >= rows || (column >>> 0) !== column || column >= width)
        {
            throw new RangeError(`table: no cell at row ${at}, column ${column}`);
        }
        return at * width + column;
    };
    /** @param {number} value */
    const fits = value=>{
        if (!Number.isInteger(value) || Math.abs(value) > MOST)
        {
            throw new RangeError(`table: ${value} is not a number a cell holds`);
        }
    };
    /** @param {number} cell */
    const own = cell=>joinWords(words[2 * cell + 1] | 0, words[2 * cell]);
    /** @param {number} cell @param {number} value */
    const store = (cell, value)=>{
        if (local)
        {
            words[2 * cell] = value;
            words[2 * cell + 1] = Math.floor(value / 2 ** 32);
            return;
        }
        // The high word as it is, mostly: the low one alone is stored whole, and a reader's
        // load of the two finds the value before or after. A bigint is garbage at each store.
        if (words[2 * cell + 1] === Math.floor(value / 2 ** 32) >>> 0)
        {
            Atomics.store(words, 2 * cell, value >>> 0);
            return;
        }
        Atomics.store(cells, cell, BigInt(value));
    };
    /** The writer's: the cell at `cell` holds `value`. @param {number} cell @param {number} value */
    const put = (cell, value)=>{
        fits(value);
        store(cell, value);
    };
    /** A counting cell's count: its two words, read until they agree. @param {number} cell */
    const count = cell=>{
        const low = cell * 2;
        for (let since = 0; ; since ||= performance.now())
        {
            const high = Atomics.load(words, low + 1);
            const read = Atomics.load(words, low);
            if (high !== BUSY && Atomics.load(words, low + 1) === high)
            {
                return joinWords(high, read);
            }
            if (since > 0 && performance.now() - since > STUCK_MS)
            {
                throw new Error(`table: cell ${cell} was left half-written`);
            }
        }
    };
    /** @param {number} at @param {number} column */
    const get = (at, column)=>{
        const cell = cellOf(at, column);
        return grows[column] === 1 ? count(cell)
            : local ? own(cell) : Number(Atomics.load(cells, cell));
    };
    /**
     * The writer's: `amount` more in the counting cell whose low word is at
     * `low`, a plain store but where it carries. A function of its own, so
     * that the path of every call is not the BigInt one's.
     *
     * @param {number} low @param {number} column @param {number} amount
     */
    const addCount = (low, column, amount)=>{
        const sum = words[low] + Math.round(amount);
        // Below the top high part a sum that does not carry stays within 2^53.
        // A negative amount refused here as in `carry`, whatever it rounds to.
        if (amount >= 0 && sum >= words[low] && sum <= 0xffffffff && words[low + 1] < HIGH_MOST)
        {
            words[low] = sum;
            return;
        }
        carry(low, column, amount);
    };
    /**
     * `addCount`'s add that carries, is refused, or reaches the top high
     * part: apart, so the plain store above stays small enough to be
     * inlined where it is called (with this inside it, an add cost 8.5 ns
     * where it cost 5.4).
     *
     * @param {number} low @param {number} column @param {number} amount
     */
    const carry = (low, column, amount)=>{
        if (!(amount >= 0) || !Number.isFinite(amount))
        {
            throw new RangeError(`table: ${columns[column]} only grows, not by ${amount}`);
        }
        // Summed word by word, every part exact: the sum as one double rounds
        // past 2^53 (2 and 2^53 - 1 come to 2^53 there, not 2^53 + 1).
        const by = Math.round(amount);
        if (by > MOST)
        {
            throw new RangeError(`table: ${columns[column]} past 2^53`);
        }
        const lows = words[low] + by % 2 ** 32;
        const high = words[low + 1] + Math.floor(by / 2 ** 32) + Math.floor(lows / 2 ** 32);
        if (high > HIGH_MOST || (high === HIGH_MOST && lows % 2 ** 32 !== 0))
        {
            throw new RangeError(`table: ${columns[column]} past 2^53`);
        }
        Atomics.store(words, low + 1, BUSY);
        Atomics.store(words, low, lows >>> 0);
        Atomics.store(words, low + 1, high);
    };
    /** The writer's: `amount` more in a cell of any sign. @param {number} cell @param {number} amount */
    const addWide = (cell, amount)=>{
        const by = Math.round(amount);
        // Within the low word, mostly: a value of the two is an object made before V8 has
        // inlined all of this, and a count is added to at every turn.
        const high = words[2 * cell + 1] | 0;
        const low = words[2 * cell] + by;
        if (low >= 0 && low <= 0xffffffff && high > HIGH_LEAST && high < HIGH_MOST)
        {
            local ? words[2 * cell] = low : Atomics.store(words, 2 * cell, low);
            return;
        }
        if (!Number.isInteger(by) || Math.abs(by) > MOST)
        {
            throw new RangeError(`table: ${amount} is not a number a cell holds`);
        }
        // One writer: it reads its own value plainly, from its two words (exact as a
        // number within 2^53), and checks the sum before the one store a reader sees,
        // so no refused sum is ever in the cell. Checked against the operands, not the
        // sum: in a double 2^53 + 1 is 2^53. The store is one of 64 bits, so a reader's
        // load is never torn. A local table has no other reader.
        const was = own(cell);
        if (by > 0 ? was > MOST - by : was < -MOST - by)
        {
            throw new RangeError(`table: ${was} and ${amount} is not a number a cell holds`);
        }
        store(cell, was + by);
    };
    /** @param {number} at */
    const row = at=>{
        /** @type {Record<string, number>} */
        const out = {};
        for (let column = 0; column < width; column++)
        {
            setOwn(out, columns[column], get(at, column));
        }
        return out;
    };
    const claimed = ()=>{
        if (!slots)
        {
            throw new TypeError('table: rows are claimed only in a table of slots');
        }
    };
    const unclaimed = ()=>{
        if (slots)
        {
            throw new TypeError('table: a table of slots counts its rows by their claims');
        }
    };
    /** @param {number} handle */
    const slot = handle=>{
        claimed();
        if (!Number.isSafeInteger(handle) || handle < rows)
        {
            return -1;
        }
        const at = handle % rows;
        const generation = (handle - at) / rows;
        return generation <= MAX_GENERATION && Atomics.load(states, at) === (generation << 2 | HELD)
            ? at : -1;
    };
    /** @param {number} owner */
    const owned = owner=>{
        claimed();
        /** @type {number[]} */
        const found = [];
        for (let at = 0; at < rows; at++)
        {
            const word = Atomics.load(states, at);
            // The owner read between two looks at the same held word is that holder's.
            if ((word & 3) === HELD && get(at, 1) === owner && Atomics.load(states, at) === word)
            {
                found.push((word >>> 2) * rows + at);
            }
        }
        return found;
    };
    /** @param {number} handle */
    const release = handle=>{
        const at = slot(handle);
        const word = (handle - at) / rows << 2;
        if (at < 0 || Atomics.compareExchange(states, at, word | HELD,
            word | FREE) !== (word | HELD))
        {
            return false;
        }
        Atomics.sub(counts, USED, 1);
        return true;
    };
    return {
        memory,
        rows,
        width,
        columns,
        set: (at, column, value)=>{
            if (grows[column] === 1)
            {
                throw new TypeError(`table: ${columns[column]} only grows, by add`);
            }
            put(cellOf(at, column), Math.round(value));
        },
        add: (at, column, amount)=>(grows[column] === 1 ? addCount(cellOf(at, column) * 2, column,
            amount)
            : addWide(cellOf(at, column), amount)),
        get,
        use: heldRows=>{
            unclaimed();
            if ((heldRows >>> 0) !== heldRows || heldRows > rows)
            {
                throw new RangeError(`table: ${heldRows} rows of ${rows}`);
            }
            Atomics.store(counts, USED, heldRows);
        },
        advance(){
            unclaimed();
            const at = Atomics.load(counts, NEXT);
            const next = at + 1 === rows ? 0 : at + 1;
            Atomics.store(counts, WRITTEN, ((Atomics.load(counts, WRITTEN) >>> 0) + 1) | 0);
            if (next === 0)
            {
                Atomics.store(counts, LAPPED, 1);
            }
            // The rows in use, never past the table: a lapped ring is full.
            const used = Atomics.load(counts, USED);
            if (used < rows)
            {
                Atomics.store(counts, USED, used + 1);
            }
            Atomics.store(counts, NEXT, next);
            return at;
        },
        used: ()=>Atomics.load(counts, USED),
        written: ()=>Atomics.load(counts, WRITTEN) >>> 0,
        row,
        all(){
            if (slots)
            {
                return [...states.keys()].filter(at=>(Atomics.load(states,
                    at) & 3) === HELD).map(row);
            }
            const used = Atomics.load(counts, USED);
            // A lapped ring starts at its oldest row, the one `advance` takes next.
            const first = Atomics.load(counts, LAPPED) !== 0 ? Atomics.load(counts, NEXT) : 0;
            const out = [];
            for (let i = 0; i < used; i++)
            {
                out.push(row((first + i) % rows));
            }
            return out;
        },
        claim(type, owner){
            claimed();
            // Refused before the row is taken: a throw past it left the row claiming for ever.
            fits(type);
            fits(owner);
            const from = Atomics.add(counts, WRITTEN, 1) >>> 0;
            for (let i = 0; i < rows; i++)
            {
                const at = (from + i) % rows;
                const word = Atomics.load(states, at);
                const generation = (word >>> 2) % MAX_GENERATION + 1;
                if ((word & 3) !== FREE
                    || Atomics.compareExchange(states, at, word,
                        generation << 2 | CLAIMING) !== word)
                {
                    continue;
                }
                for (let column = 0; column < width; column++)
                {
                    const cell = cellOf(at, column);
                    if (grows[column] === 1)
                    {
                        // The row is no one's until it is held: its count starts again.
                        Atomics.store(words, cell * 2 + 1, 0);
                        Atomics.store(words, cell * 2, 0);
                        continue;
                    }
                    put(cell, column === 0 ? type : column === 1 ? owner : 0);
                }
                Atomics.store(states, at, generation << 2 | HELD);
                Atomics.add(counts, USED, 1);
                return generation * rows + at;
            }
            return -1;
        },
        slot,
        release,
        owned,
        releaseOwner: owner=>owned(owner).filter(release).length,
    };
}
