/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Room in one segment of the cache's hot part, in blocks of a power of two
 * from `GRAIN` to the segment's size: a body is placed in the smallest free
 * block that holds it, split from a larger one where none is free, and the
 * end of the block it leaves is free again at once, as the blocks of a power
 * of two that make it up: a body takes its length rounded to a grain, and
 * small bodies lie several to a page. A block given back joins its twin when
 * the twin is free too, so a segment whose bodies all went is one free block
 * again and can be let go whole. `wasted` counts what the rounding to a grain
 * costs.
 *
 * Only the keeper touches its lists in the arena. Threads sharing the lists
 * of a memory's small ranges place and give under the memory's lock.
 * Each body placed says
 * whose it is, so the keeper can tell what would have to leave for a larger
 * block to form (`ownersWithin`), and a memory gives back a thread's bodies
 * when it is said gone (`bodies`).
 */

/** A page: a segment's size is whole pages. */
export const UNIT = 4096;
/**
 * The tests' own look at every keeper's segments (`test.fixture.js`), told of each keeper as it
 * opens: nobody's in a run, and asked nothing after.
 *
 * @type {{ opened: ((keeper: object, pastLists: () => string | null) => void) | null }}
 */
export const watchSegments = { opened: null };
/**
 * The smallest block, where a body's length is rounded to. The lists cost 9
 * bytes a grain of every segment (`createBuddy`): a smaller grain saves less
 * rounding than its lists take on the sizes a run asks for.
 */
export const GRAIN = 512;

/** @param {number} n */
const log2 = n=>31 - Math.clz32(n);
/** By the grain a block starts at (`orders`): a free block, its order below this bit. */
const FREE = 0x40;
/** By the grain a body starts at (`orders`). */
const BODY = 0x20;
/**
 * By the grain a block given away starts at (`withdraw`), its order below these bits: no
 * room and no body, so nothing is placed there and no twin joins it.
 */
const AWAY = FREE | BODY;
/** The order's bits of a mark. */
const ORDER = 0x1f;

/** @param {number} grains */
const orderOf = grains=>(grains <= 1 ? 0 : log2(grains - 1) + 1);

/**
 * The bytes of the free block a body of `length` bytes is placed in: what
 * must be free, or made free, for it.
 *
 * @param {number} length
 */
export const blockOf = length=>GRAIN << orderOf(Math.ceil(length / GRAIN));

/** The bytes a body of `length` takes once placed. @param {number} length */
export const grainsOf = length=>Math.ceil(length / GRAIN) * GRAIN;

/**
 * Throws where `bytes` is no segment's size: a power of two from `UNIT` to
 * 1 GiB, so that a block's size and offset stay within the 32-bit words a
 * block is counted in.
 *
 * @param {number} bytes
 */
export const checkSegmentBytes = bytes=>{
    if (!Number.isInteger(bytes) || bytes < UNIT || bytes > 1 << 30 || (bytes & (bytes - 1)) !== 0)
    {
        throw new RangeError(
            `cache: a segment of ${bytes} bytes is not a power of two from ${UNIT} to 1 GiB`);
    }
};

/** The words of a buddy's lists (`store`) before its marks, of a segment of `bytes`. @param {number} bytes */
const wordsOf = bytes=>2 * (log2(bytes / GRAIN) + 1) + 2 * (bytes / GRAIN) + 3;

/**
 * The bytes a buddy's lists take where they are kept in a memory (`store`):
 * its words, then a byte a grain.
 *
 * @param {number} bytes  the segment's size
 */
export const buddyBytes = bytes=>{
    checkSegmentBytes(bytes);
    return wordsOf(bytes) * 4 + bytes / GRAIN;
};

/**
 * @param {number} bytes  the segment's size (`checkSegmentBytes`)
 * @param {{ buffer: ArrayBufferLike, at: number, fresh: boolean, from?: number }} [store]  where
 *     its lists lie (`buddyBytes` long, `at` a multiple of 4), made there where `fresh`, else
 *     read as another thread left them, or as `grown` copied them from a buddy of `from` bytes,
 *     the room past those made free; none, arrays of its own
 */
export function createBuddy(bytes, store){
    checkSegmentBytes(bytes);
    const top = log2(bytes / GRAIN);
    const grains = bytes / GRAIN;
    const words = store === undefined ? new Int32Array(wordsOf(bytes))
        : new Int32Array(store.buffer, store.at, wordsOf(bytes));
    const fresh = store === undefined || store.fresh;
    /*
     * Free blocks by order (block = GRAIN << order), each order a list linked
     * through the grain its blocks start at, taken from the front and added at
     * the back: a block is taken, joined to its twin or added with no object
     * made, where a set of offsets made garbage on most of those changes.
     */
    /** By order: the grain the first free block starts at, -1 where none is free. */
    const heads = words.subarray(0, top + 1);
    /** By order: the grain the last free block starts at. */
    const tails = words.subarray(top + 1, 2 * (top + 1));
    /**
     * By the grain a free block starts at: the next and previous free block
     * of its order, -1 for none. By the grain a body starts at, as it is on
     * no list: whose it is (`own`) and its length in grains.
     */
    const next = words.subarray(2 * (top + 1), 2 * (top + 1) + grains);
    const owners = next;
    const previous = words.subarray(2 * (top + 1) + grains, 2 * (top + 1) + 2 * grains);
    const lengths = previous;
    /** Bodies placed, the bytes they take and the bytes they were asked for. */
    const counts = words.subarray(2 * (top + 1) + 2 * grains);
    const GIVEN = 0;
    const USED = 1;
    const ASKED = 2;
    /**
     * By the grain a block starts at: `FREE` or `AWAY` and its order, `BODY`, or -1 where
     * none starts.
     */
    const orders = store === undefined ? new Int8Array(grains)
        : new Int8Array(store.buffer, store.at + words.byteLength, grains);

    /** The largest order freed since `weighed`: a list opened over others' marks says all. */
    let freedMost = top;

    /** @param {number} order @param {number} start  a block not free, added free */
    const addFree = (order, start)=>{
        orders[start] = FREE | order;
        if (order > freedMost)
        {
            freedMost = order;
        }
        next[start] = -1;
        previous[start] = tails[order];
        if (tails[order] >= 0)
        {
            next[tails[order]] = start;
        }
        else
        {
            heads[order] = start;
        }
        tails[order] = start;
    };

    /** @param {number} start  a free block, taken off its list */
    const takeFree = start=>{
        const order = orders[start] & ORDER;
        orders[start] = -1;
        if (previous[start] >= 0)
        {
            next[previous[start]] = next[start];
        }
        else
        {
            heads[order] = next[start];
        }
        if (next[start] >= 0)
        {
            previous[next[start]] = previous[start];
        }
        else
        {
            tails[order] = previous[start];
        }
    };

    /** The block of `order` at `start` free, joined with its twins as far as they are. @param {number} order @param {number} start */
    const join = (order, start)=>{
        while (order < top)
        {
            const twin = start ^ (1 << order);
            if (orders[twin] !== (FREE | order))
            {
                break;
            }
            takeFree(twin);
            start = Math.min(start, twin);
            order++;
        }
        addFree(order, start);
    };

    /**
     * The order of the free block that holds the one of `order` at `start`, past `top` where
     * none does.
     *
     * @param {number} start @param {number} order
     */
    const freeAround = (start, order)=>{
        let at = order;
        while (at <= top && orders[start & -(1 << at)] !== (FREE | at))
        {
            at++;
        }
        return at;
    };

    /**
     * The free block of order `at` that holds `start` taken off its list and split down to
     * the one of `order` that starts there, the half that does not hold it left free each time.
     *
     * @param {number} start @param {number} at @param {number} order
     */
    const splitTo = (start, at, order)=>{
        let block = start & -(1 << at);
        takeFree(block);
        while (at > order)
        {
            at--;
            const upper = block + (1 << at);
            addFree(at, start >= upper ? block : upper);
            block = start >= upper ? upper : block;
        }
    };

    /**
     * The block of `order` at `start`, off every list, made a body of `count` grains
     * asked for `length` bytes: the end it leaves free as the blocks that make it up,
     * largest first - no twin of them is free, the body lying in each. `place` writes
     * these steps again for now, a temporary exception measured there; `placeAt`
     * calls this.
     *
     * @param {number} start @param {number} order @param {number} count
     * @param {number} length @param {number} owner
     */
    const body = (start, order, count, length, owner)=>{
        for (let end = 1 << order, piece = order - 1; piece >= 0; piece--)
        {
            if (end - (1 << piece) >= count)
            {
                end -= 1 << piece;
                addFree(piece, start + end);
            }
        }
        owners[start] = owner;
        lengths[start] = count;
        orders[start] = BODY;
        counts[GIVEN]++;
        counts[USED] += count * GRAIN;
        counts[ASKED] += length;
    };

    if (fresh)
    {
        heads.fill(-1);
        tails.fill(-1);
        orders.fill(-1);
        counts.fill(0);
        addFree(top, 0);
    }
    else if (store?.from !== undefined)
    {
        for (let at = store.from / GRAIN; at < grains; at *= 2)
        {
            join(log2(at), at);
        }
    }

    /**
     * The grains to where the next body or free block starts from `at`, where one starts. Lists
     * another wrote over have a length or a mark no list has: said here with what lies there, as
     * a walk that went on by them would stand still or go back, and never end.
     *
     * @param {number} at
     */
    const stepAt = at=>{
        const mark = orders[at];
        const step = mark === BODY ? lengths[at] : (mark & FREE) !== 0 && mark > 0
            ? 1 << (mark & ORDER) : 0;
        if (step > 0 && step <= grains - at)
        {
            return step;
        }
        const near = (/** @type {Int32Array | Int8Array} */ list)=>
            Array.from(list.subarray(Math.max(0, at - 4), at + 5)).join(' ');
        throw new Error(`cache: a segment's room lists are not whole at ${at * GRAIN} of ${bytes}`
            + ` bytes: mark ${mark}, length ${lengths[at]}, owner ${owners[at]}; about it marks`
            + ` ${near(orders)}, lengths ${near(lengths)}, owners ${near(owners)}; ${
                counts[GIVEN]} bodies of ${counts[USED]} bytes counted`);
    };

    const self = {
        bytes,
        /**
         * Room for `length` bytes ending at `below` at most: its offset, or
         * -1 where no block holds it. A segment that holds memory only up to
         * `below` is placed in within that. `owner` (`own`) is written before the
         * block says it is a body, so no body is ever seen with none.
         *
         * @param {number} length @param {number} [below] @param {number} [owner]
         */
        place(length, below = bytes, owner = -1){
            if (!(length > 0) || length > bytes)
            {
                return -1;
            }
            const count = Math.ceil(length / GRAIN);
            const order = orderOf(count);
            /** The last grain a body may start at. */
            const last = Math.floor(below / GRAIN) - count;
            let start = -1;
            let at = order;
            for (; at <= top; at++)
            {
                // The body lies at its block's start: a block running past
                // `below` holds it where that start is low enough. Below the
                // whole segment, the first block of a list is. A list is walked
                // from its head: the keeper places below a segment's reach on
                // every reserve in a segment not grown whole, and walks 1.0 to
                // 1.2 blocks a call, 10 at most (the cache bench, the workloads
                // bench, the concurrency gate), so no heap of starts pays.
                for (let block = heads[at]; block >= 0 && start < 0; block = next[block])
                {
                    start = block <= last ? block : -1;
                }
                if (start >= 0)
                {
                    break;
                }
            }
            if (start < 0)
            {
                return -1;
            }
            takeFree(start);
            // Split down to the order asked, the upper halves left free.
            while (at > order)
            {
                at--;
                addFree(at, start + (1 << at));
            }
            // A temporary exception: `body`'s steps written here again, not called.
            // `body` has no cold part to move out (no throw, message or figure), yet
            // inlined into the keeper's loop over its segments its call made a put of
            // new names slower (each tree alone, 12 runs in rotation, medians: 3306 ns
            // shared, 3217 copied, 1.4.2 3090; placeIn 31.5% of the run shared, 25.6%
            // copied, 24.0% in 1.4.2; Node 24). Removed - `place` calling `body` again -
            // once an engine inlines it as it inlines these lines (measure put new).
            for (let end = 1 << order, piece = order - 1; piece >= 0; piece--)
            {
                if (end - (1 << piece) >= count)
                {
                    end -= 1 << piece;
                    addFree(piece, start + end);
                }
            }
            owners[start] = owner;
            lengths[start] = count;
            orders[start] = BODY;
            counts[GIVEN]++;
            counts[USED] += count * GRAIN;
            counts[ASKED] += length;
            return start * GRAIN;
        },
        /**
         * Room for `length` bytes placed at `offset`, where `place` could have put it:
         * a multiple of the block it takes, inside a block free now. Whether it was.
         * What a store whose lists are made again from its own records places by.
         *
         * @param {number} offset @param {number} length @param {number} [owner]
         */
        placeAt(offset, length, owner = -1){
            const count = Math.ceil(length / GRAIN);
            const order = orderOf(count);
            const start = offset / GRAIN;
            if (!(length > 0) || !Number.isInteger(start) || start < 0
                || start + (1 << order) > grains || (start & ((1 << order) - 1)) !== 0)
            {
                return false;
            }
            // The free block that holds it, of its order or larger.
            const at = freeAround(start, order);
            if (at > top)
            {
                return false;
            }
            splitTo(start, at, order);
            body(start, order, count, length, owner);
            return true;
        },
        /**
         * The body at `offset` made `length` bytes long in place, where the grains
         * after it are free inside the block it was placed in and below `below`: a
         * body lies in its block, from its start, so it grows no further than that
         * block. Whether it did; false changes nothing. The grains it leaves free past
         * its new end are blocks of a power of two again, joined as far as they go.
         *
         * @param {number} offset @param {number} length @param {number} [below]
         */
        grow(offset, length, below = bytes){
            const start = offset / GRAIN;
            if (orders[start] !== BODY)
            {
                throw new Error(`cache: no body at ${offset} to grow`);
            }
            const count = lengths[start];
            const wanted = Math.ceil(length / GRAIN);
            if (wanted <= count)
            {
                return true;
            }
            if (wanted > 1 << orderOf(count) || (start + wanted) * GRAIN > below)
            {
                return false;
            }
            // The grains after it: free blocks, each starting where the one before ends
            // (its tail was left so, and given back so).
            let end = start + count;
            for (; end < start + wanted; end += 1 << (orders[end] & ORDER))
            {
                // Nothing starts there, a body does, or a page given away.
                if ((orders[end] & AWAY) !== FREE)
                {
                    return false;
                }
            }
            for (let at = start + count; at < end;)
            {
                const step = 1 << (orders[at] & ORDER);
                takeFree(at);
                at += step;
            }
            lengths[start] = wanted;
            counts[USED] += (wanted - count) * GRAIN;
            counts[ASKED] += (wanted - count) * GRAIN;
            // What it took past its new end, free again as the largest aligned blocks.
            for (let at = start + wanted; at < end;)
            {
                let piece = 0;
                while (at % (2 << piece) === 0 && at + (2 << piece) <= end)
                {
                    piece++;
                }
                join(piece, at);
                at += 1 << piece;
            }
            return true;
        },
        /**
         * Gives back the body at `offset`, which held `length` bytes.
         *
         * @param {number} offset @param {number} length
         */
        give(offset, length){
            let at = offset / GRAIN;
            if (orders[at] !== BODY)
            {
                throw new Error(`cache: no body at ${offset} to give back`);
            }
            const count = lengths[at];
            orders[at] = -1;
            counts[GIVEN]--;
            counts[USED] -= count * GRAIN;
            counts[ASKED] -= length;
            // Its grains as the blocks that make them up, the block it was
            // placed in starting with it: largest first.
            for (let piece = orderOf(count); piece >= 0; piece--)
            {
                if (at + (1 << piece) <= offset / GRAIN + count)
                {
                    join(piece, at);
                    at += 1 << piece;
                }
            }
        },
        /**
         * Says whose the body at `offset` is, for `ownersWithin`.
         *
         * @param {number} offset @param {number} owner
         */
        own(offset, owner){
            owners[offset / GRAIN] = owner;
        },
        /**
         * The owners of the bodies within `span` bytes from `from`, a span of
         * a block's size and place that holds a body, in order: every body
         * that starts in it lies in the block it was placed in, and so inside
         * it, but for one placed in a larger block before it, which may run
         * into it.
         *
         * @param {number} from @param {number} span @returns {number[]}
         */
        ownersWithin(from, span){
            /** @type {number[]} */
            const found = [];
            found.length = self.ownersInto(from, span, found);
            return found;
        },
        /**
         * `ownersWithin` written into the front of `found`, what lies past
         * them left as it was: how many. A caller that asks at every reserve
         * keeps one array, and an array cut short lets go of its room.
         *
         * @param {number} from @param {number} span @param {number[]} found
         * @returns {number}
         */
        ownersInto(from, span, found){
            let count = 0;
            let at = from / GRAIN;
            // Only where a body or a free block starts is a mark: the first
            // mark at the starts of ever larger blocks around the span is
            // the one that may run into it.
            for (let order = log2(span / GRAIN) + 1; order <= top; order++)
            {
                const start = at & -(1 << order);
                if (orders[start] !== -1)
                {
                    if (orders[start] === BODY && start + lengths[start] > at)
                    {
                        found[count++] = owners[start];
                        at = start + lengths[start];
                    }
                    break;
                }
            }
            while (at < (from + span) / GRAIN)
            {
                // A body or a free block starts here.
                if (orders[at] === BODY)
                {
                    found[count++] = owners[at];
                }
                at += stepAt(at);
            }
            return count;
        },
        /**
         * Each body placed, its offset and its owner (`own`), handed to `visit`
         * in order: a memory gives back those of a thread said gone.
         *
         * @param {(offset: number, owner: number) => void} visit
         */
        bodies(visit){
            for (let at = 0; at < grains;)
            {
                if (orders[at] === BODY)
                {
                    const length = lengths[at];
                    visit(at * GRAIN, owners[at]);
                    at += length;
                }
                else
                {
                    at += orders[at] === -1 ? 1 : 1 << (orders[at] & ORDER);
                }
            }
        },
        /**
         * A buddy of `size` bytes, a larger power of two, its lists at `into`
         * (`buddyBytes(size)` long, apart from these): its bodies and free blocks these,
         * copied, and the room past `bytes` free. Lists made so as a segment fills cost
         * what is placed, not the whole segment from its take.
         *
         * @param {number} size @param {{ buffer: ArrayBufferLike, at: number }} into
         */
        grown(size, into){
            checkSegmentBytes(size);
            if (!(size > bytes))
            {
                throw new RangeError(`cache: room lists of ${bytes} bytes grown to ${size}`);
            }
            const wide = log2(size / GRAIN) + 1;
            const lists = new Int32Array(into.buffer, into.at, wordsOf(size));
            lists.fill(-1, 0, 2 * wide);
            lists.set(heads, 0);
            lists.set(tails, wide);
            lists.set(next, 2 * wide);
            lists.set(previous, 2 * wide + size / GRAIN);
            lists.set(counts, 2 * wide + 2 * (size / GRAIN));
            const marks = new Int8Array(into.buffer, into.at + lists.byteLength, size / GRAIN);
            marks.set(orders);
            marks.fill(-1, grains);
            return createBuddy(size,
                { buffer: into.buffer, at: into.at, fresh: false, from: bytes });
        },
        /** Whose the body at `offset` is (`own`). @param {number} offset */
        ownerOf: (/** @type {number} */ offset)=>owners[offset / GRAIN],
        /** Whether a body starts at `offset`. @param {number} offset */
        holds: (/** @type {number} */ offset)=>offset >= 0 && offset < bytes
            && offset % GRAIN === 0 && orders[offset / GRAIN] === BODY,
        /** The length a body was placed with: its grains' bytes. @param {number} offset */
        lengthOf: (/** @type {number} */ offset)=>lengths[offset / GRAIN] * GRAIN,
        /** The bytes its lists take beside the segment: heads, tails, links and marks. */
        metadataBytes: ()=>words.byteLength + orders.byteLength,
        /**
         * Whether a free block of `span` bytes may have come since `weighed`: where none did, one
         * who found none then finds none now.
         *
         * @param {number} span
         */
        freed: span=>freedMost >= 0 && 1 << freedMost >= span / GRAIN,
        weighed(){
            freedMost = -1;
        },
        /**
         * A whole free `span` (a power of two, on a multiple of itself) that ends at `below`
         * at most taken out of the room, of the smallest free block that has one, the last in
         * it: nothing is placed there until `restore`. Its offset, or -1 where none is.
         *
         * @param {number} span @param {number} below
         */
        withdraw(span, below){
            const unit = log2(span / GRAIN);
            const most = Math.floor(below / span) << unit;
            for (let at = unit; at <= top; at++)
            {
                for (let block = heads[at]; block >= 0; block = next[block])
                {
                    const start = Math.min(block + (1 << at), most) - (1 << unit);
                    if (start >= block)
                    {
                        self.withdrawAt(start * GRAIN, span);
                        return start * GRAIN;
                    }
                }
            }
            return -1;
        },
        /**
         * The free `span` at `offset` taken out of the room (`withdraw`), where a free block
         * holds all of it. Whether one did.
         *
         * @param {number} offset @param {number} span
         */
        withdrawAt(offset, span){
            const unit = log2(span / GRAIN);
            const start = offset / GRAIN;
            const at = freeAround(start, unit);
            if (at > top)
            {
                return false;
            }
            splitTo(start, at, unit);
            orders[start] = AWAY | unit;
            return true;
        },
        /** The span withdrawn at `offset` room again, joined as far as it goes. @param {number} offset */
        restore(offset){
            const start = offset / GRAIN;
            const mark = orders[start];
            if ((mark & AWAY) !== AWAY || mark === -1)
            {
                throw new Error(`cache: no room withdrawn at ${offset}`);
            }
            orders[start] = -1;
            join(mark & ORDER, start);
        },
        /** Whether the span at `offset` is free, withdrawn or not. @param {number} offset @param {number} span */
        bare: (offset, span)=>self.away(offset)
            || freeAround(offset / GRAIN, log2(span / GRAIN)) <= top,
        /** Whether a span withdrawn starts at `offset`. @param {number} offset */
        away: (/** @type {number} */ offset)=>orders[offset / GRAIN] !== -1
            && (orders[offset / GRAIN] & AWAY) === AWAY,
        /**
         * The first block for `length` bytes below `below` that is all free or withdrawn, some
         * of it withdrawn (in spans of `span`), so a body fits once those are restored: its
         * offset, or -1. `past`: of those from that offset on, a block's own.
         *
         * @param {number} length @param {number} span @param {number} below @param {number} [past]
         */
        formable(length, span, below, past = 0){
            const size = Math.max(blockOf(length), span) / GRAIN;
            for (let block = past / GRAIN; block * GRAIN + length <= below; block += size)
            {
                let some = false;
                let at = block;
                while (at < block + size && orders[at] !== -1 && (orders[at] & FREE) !== 0)
                {
                    some ||= (orders[at] & AWAY) === AWAY;
                    at += 1 << (orders[at] & ORDER);
                }
                if (some && at >= block + size)
                {
                    return block * GRAIN;
                }
            }
            return -1;
        },
        /** Where the last body ends, 0 with none. */
        end(){
            let end = 0;
            for (let at = 0; at < grains;)
            {
                const placed = orders[at] === BODY;
                at += stepAt(at);
                end = placed ? at : end;
            }
            return end * GRAIN;
        },
        /** The bytes of whole free spans below `below` (`withdraw`). @param {number} span @param {number} below */
        freeSpans(span, below){
            const unit = log2(span / GRAIN);
            const most = Math.floor(below / span) << unit;
            let spans = 0;
            for (let at = unit; at <= top; at++)
            {
                for (let block = heads[at]; block >= 0; block = next[block])
                {
                    // Whole spans: both ends lie on a multiple of one.
                    spans += Math.max(0, Math.min(block + (1 << at), most) - block) / (1 << unit);
                }
            }
            return spans * span;
        },
        /**
         * The free bytes of each `span` below `below` that is not free whole, added to its place
         * in `into`: all of them. What bodies moved together would leave.
         *
         * @param {number} span @param {number} below @param {Int32Array} into
         */
        holesIn(span, below, into){
            const unit = log2(span / GRAIN);
            let all = 0;
            for (let at = 0; at < unit; at++)
            {
                for (let block = heads[at]; block >= 0; block = next[block])
                {
                    const free = block * GRAIN < below ? GRAIN << at : 0;
                    into[block >>> unit] += free;
                    all += free;
                }
            }
            return all;
        },
        /**
         * Room for `length` bytes ending at `below` in a free block smaller than `span`, so in one
         * that holds something already, and none of those from `except` to `to`: its offset, or -1.
         *
         * @param {number} length @param {number} span @param {number} below
         * @param {number} except @param {number} to
         */
        placeInHole(length, span, below, except, to){
            const count = Math.ceil(length / GRAIN);
            const last = Math.floor(below / GRAIN) - count;
            for (let at = orderOf(count); at <= top && GRAIN << at < span; at++)
            {
                for (let block = heads[at]; block >= 0; block = next[block])
                {
                    if (block <= last && (block * GRAIN < except || block * GRAIN >= to))
                    {
                        self.placeAt(block * GRAIN, length);
                        return block * GRAIN;
                    }
                }
            }
            return -1;
        },
        /** No body placed: the segment can be let go whole. */
        empty: ()=>counts[GIVEN] === 0,
        /** Bytes the bodies placed take. */
        used: ()=>counts[USED],
        /** Bytes of those the bodies do not fill. */
        wasted: ()=>counts[USED] - counts[ASKED],
        /**
         * The largest body a `place` ending at `below` would find room for now: the
         * largest block free, where `below` is the segment's end. A segment that holds
         * memory only up to `below` (spans whose room is not a power of two) counts each
         * free block to there - one past it holds nothing - walking every free block,
         * for a figure or a refusal's words, not a place.
         *
         * @param {number} [below]
         */
        largest(below = bytes){
            let most = 0;
            for (let order = top; order >= 0; order--)
            {
                for (let start = heads[order]; start >= 0; start = next[start])
                {
                    const room = Math.min(below, (start + (1 << order)) * GRAIN) - start * GRAIN;
                    most = Math.max(most, room);
                    if (room === GRAIN << order)
                    {
                        // No block of this order or below holds more.
                        return most;
                    }
                }
                if (most >= GRAIN << order)
                {
                    return most;
                }
            }
            return most;
        },
    };
    return self;
}

/** @typedef {ReturnType<typeof createBuddy>} Buddy */
