/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * queue - a thread's own first-in first-out list: what a side keeps waiting
 * to go (a link's records not sent, a channel client's calls with no slot),
 * taken from the head as room comes, and taken out from anywhere when its
 * time runs out or its caller gives up.
 *
 * A push answers a ticket, the item's number since the queue began, kept
 * beside it; tickets only grow, so the list is in their order. Taking from
 * the head is O(1); taking out by ticket finds it by halves, O(log n), and
 * leaves a hole; the list is made again without its holes once they are half
 * of it, wherever they lie - one item stuck at the head while others come
 * and go leaves no list that grows. An array's own shift or splice moves
 * everything after the item, so a queue of n emptied that way costs n^2 (an
 * `unkeep` of 32 000 keeps of a name took 368 ms; this way 5).
 *
 * @template T
 */
export function createQueue(){
    /** The items, a taken-out one `undefined`; an item is never `undefined` itself. @type {(T | undefined)[]} */
    let items = [];
    /** Each item's ticket, beside it. @type {number[]} */
    let tickets = [];
    /** Where the head lies in `items`: every one before it is gone. */
    let head = 0;
    /** The items waiting, holes not counted. */
    let count = 0;
    let next = 0;
    /** The head moved past the holes; the list made again once half of it is holes. */
    const tidy = ()=>{
        while (head < items.length && items[head] === undefined)
        {
            head++;
        }
        if (count === 0)
        {
            items.length = 0;
            tickets.length = 0;
            head = 0;
        }
        else if (items.length > 32 && count * 2 < items.length)
        {
            /** @type {(T | undefined)[]} */
            const kept = [];
            /** @type {number[]} */
            const keptTickets = [];
            for (let at = head; at < items.length; at++)
            {
                if (items[at] !== undefined)
                {
                    kept.push(items[at]);
                    keptTickets.push(tickets[at]);
                }
            }
            items = kept;
            tickets = keptTickets;
            head = 0;
        }
    };
    /** Where `ticket` lies in the list, -1 where it is not there. @param {number} ticket */
    const find = ticket=>{
        let low = head;
        let high = items.length - 1;
        while (low <= high)
        {
            const middle = (low + high) >>> 1;
            const at = tickets[middle];
            if (at === ticket)
            {
                return middle;
            }
            if (at < ticket)
            {
                low = middle + 1;
            }
            else
            {
                high = middle - 1;
            }
        }
        return -1;
    };
    return {
        /** The items waiting. */
        get length(){
            return count;
        },
        /** `item` at the tail: its ticket. @param {T} item */
        push(item){
            items.push(item);
            tickets.push(next);
            count++;
            return next++;
        },
        /** The item at the head, `undefined` where none waits. */
        peek: ()=>(count > 0 ? items[head] : undefined),
        /** The ticket of the item at the head, -1 where none waits. */
        headTicket: ()=>(count > 0 ? tickets[head] : -1),
        /** The item at the head taken: `undefined` where none waits. */
        shift(){
            if (count === 0)
            {
                return undefined;
            }
            const item = items[head];
            items[head] = undefined;
            count--;
            tidy();
            return item;
        },
        /**
         * The item of `ticket` taken out from where it is: it, or `undefined`
         * where it is not waiting (taken already, or never pushed).
         *
         * @param {number} ticket
         */
        remove(ticket){
            const at = find(ticket);
            const item = at < 0 ? undefined : items[at];
            if (item === undefined)
            {
                return undefined;
            }
            items[at] = undefined;
            count--;
            tidy();
            return item;
        },
        /** Every item waiting taken, head first. */
        takeAll(){
            /** @type {T[]} */
            const all = [];
            for (let at = head; at < items.length; at++)
            {
                const item = items[at];
                if (item !== undefined)
                {
                    all.push(item);
                }
            }
            items.length = 0;
            tickets.length = 0;
            head = 0;
            count = 0;
            return all;
        },
    };
}
