/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whole numbers by name, for what comes and goes under a name of its own each time, as held memory
 * does: a `Map` makes an entry for each in JavaScriptCore, and its table anew each few times in
 * V8. Here the names lie in one list and their numbers beside them, as `by-number.js` has it: each
 * at the first free place from where its name falls, one deleted having those after it moved back
 * over its place. The lists grow by doubling and stay as long as the most held at once needs.
 */

/** Places a table starts with. */
const LEAST = 16;
/** How many of a name's last units say where it falls: names of one kind differ there. */
const TOLD = 8;

/** The name asked last and where it falls: a name is reserved, committed and forgotten in a row. */
let lastName = '';
let lastFall = 0;
/** @param {string} name */
const fallOf = name=>{
    if (name === lastName)
    {
        return lastFall;
    }
    let sum = name.length;
    for (let k = Math.max(0, name.length - TOLD); k < name.length; k++)
    {
        sum = Math.imul(sum ^ name.charCodeAt(k), 0x01000193);
    }
    lastName = name;
    lastFall = Math.imul(sum, 0x9e3779b1) >>> 7;
    return lastFall;
};

/** @returns {ByName} */
export function byName(){
    let mask = LEAST - 1;
    /** @type {(string | undefined)[]} undefined where the place is free */
    let names = new Array(LEAST).fill(undefined);
    let falls = new Int32Array(LEAST);
    let numbers = new Int32Array(LEAST);
    let count = 0;
    /** The place `name` is at, or the free one it would take. @param {string} name @param {number} fall */
    const placeOf = (name, fall)=>{
        let at = fall & mask;
        while (names[at] !== undefined && (falls[at] !== fall || names[at] !== name))
        {
            at = (at + 1) & mask;
        }
        return at;
    };
    const grow = ()=>{
        const [oldNames, oldFalls, oldNumbers] = [names, falls, numbers];
        mask = mask * 2 + 1;
        names = new Array(mask + 1).fill(undefined);
        falls = new Int32Array(mask + 1);
        numbers = new Int32Array(mask + 1);
        for (let k = 0; k < oldNames.length; k++)
        {
            const name = oldNames[k];
            if (name !== undefined)
            {
                const at = placeOf(name, oldFalls[k]);
                names[at] = name;
                falls[at] = oldFalls[k];
                numbers[at] = oldNumbers[k];
            }
        }
    };
    return {
        get size(){
            return count;
        },
        get(name){
            const at = placeOf(name, fallOf(name));
            return names[at] === undefined ? -1 : numbers[at];
        },
        set(name, number){
            const fall = fallOf(name);
            let at = placeOf(name, fall);
            if (names[at] === undefined)
            {
                if ((count + 1) * 2 > mask)
                {
                    grow();
                    at = placeOf(name, fall);
                }
                count++;
                names[at] = name;
                falls[at] = fall;
            }
            numbers[at] = number;
        },
        delete(name){
            let hole = placeOf(name, fallOf(name));
            if (names[hole] === undefined)
            {
                return false;
            }
            count--;
            for (let at = (hole + 1) & mask; names[at] !== undefined; at = (at + 1) & mask)
            {
                // One that falls past the hole stays: a look for it starts after the hole.
                if (((at - falls[at]) & mask) >= ((at - hole) & mask))
                {
                    names[hole] = names[at];
                    falls[hole] = falls[at];
                    numbers[hole] = numbers[at];
                    hole = at;
                }
            }
            names[hole] = undefined;
            return true;
        },
        names: ()=>/** @type {string[]} */ (names.filter(name=>name !== undefined)),
        clear(){
            names.fill(undefined);
            count = 0;
        },
    };
}

/**
 * @typedef {Object} ByName
 * @property {number} size
 * @property {(name: string) => number} get  -1 where it has none
 * @property {(name: string, number: number) => void} set  a whole number of 32 bits, not below 0
 * @property {(name: string) => boolean} delete  whether it was there
 * @property {() => string[]} names  those there, a list of its own
 * @property {() => void} clear
 */
