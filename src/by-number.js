/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values by whole number of 32 bits, for what comes and goes a call: a `Map` makes a new table
 * of itself each few times a key is set and deleted, some 150 bytes a call in V8. Here the
 * numbers lie in one table and their values beside them, each at the first free place from
 * where its number falls; a value deleted has those after it moved back over its place. The
 * tables grow by doubling and stay as long as the most ever held at once needs.
 */

/** Places a table starts with. */
const LEAST = 16;

/** Where a number falls in a table of `mask` + 1 places. @param {number} key @param {number} mask */
const homeOf = (key, mask)=>(Math.imul(key, 0x9e3779b1) >>> 15) & mask;

/** @template T @returns {ByNumber<T>} */
export function byNumber(){
    let mask = LEAST - 1;
    let keys = new Int32Array(LEAST);
    /** @type {any[]} undefined where the place is free */
    let values = new Array(LEAST).fill(undefined);
    let count = 0;
    /** The place `key` is at, or the free one it would take. @param {number} key */
    const placeOf = key=>{
        key |= 0;
        let at = homeOf(key, mask);
        while (values[at] !== undefined && keys[at] !== key)
        {
            at = (at + 1) & mask;
        }
        return at;
    };
    const grow = ()=>{
        const oldKeys = keys;
        const old = values;
        mask = mask * 2 + 1;
        keys = new Int32Array(mask + 1);
        values = new Array(mask + 1).fill(undefined);
        for (let k = 0; k < old.length; k++)
        {
            if (old[k] !== undefined)
            {
                const at = placeOf(oldKeys[k]);
                keys[at] = oldKeys[k];
                values[at] = old[k];
            }
        }
    };
    return {
        get size(){
            return count;
        },
        get(key){
            return values[placeOf(key)];
        },
        has(key){
            return values[placeOf(key)] !== undefined;
        },
        set(key, value){
            if (value === undefined)
            {
                throw new TypeError('by-number: undefined is no value');
            }
            let at = placeOf(key);
            if (values[at] === undefined)
            {
                if ((count + 1) * 2 > mask)
                {
                    grow();
                    at = placeOf(key);
                }
                count++;
                keys[at] = key;
            }
            values[at] = value;
        },
        delete(key){
            let hole = placeOf(key);
            if (values[hole] === undefined)
            {
                return false;
            }
            count--;
            for (let at = (hole + 1) & mask; values[at] !== undefined; at = (at + 1) & mask)
            {
                // One that falls past the hole stays: a look for it starts after the hole.
                if (((at - homeOf(keys[at], mask)) & mask) >= ((at - hole) & mask))
                {
                    keys[hole] = keys[at];
                    values[hole] = values[at];
                    hole = at;
                }
            }
            values[hole] = undefined;
            return true;
        },
        clear(){
            values.fill(undefined);
            count = 0;
        },
        count(test){
            let met = 0;
            for (let k = 0; k < values.length; k++)
            {
                met += values[k] !== undefined && test(values[k]) ? 1 : 0;
            }
            return met;
        },
        takeAll(){
            const all = values.filter(value=>value !== undefined);
            this.clear();
            return all;
        },
    };
}

/**
 * @template T
 * @typedef {Object} ByNumber
 * @property {number} size
 * @property {(key: number) => T | undefined} get
 * @property {(key: number) => boolean} has
 * @property {(key: number, value: T) => void} set  any value but undefined
 * @property {(key: number) => boolean} delete  whether it was there
 * @property {() => void} clear
 * @property {(test: (value: T) => boolean) => number} count  how many `test` holds of
 * @property {() => T[]} takeAll  every value, the table left empty
 */
