/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { withoutInternal } from '../scripts/internal-members.mjs';

/** A declaration file as tsc writes one: an inferred object type with an internal member. */
const DECLARED = `export function openThing(): {
    /** Public. */
    take(): number;
    /** @internal the wiring */
    wire(id: number, place: {
        at: number;
        bytes: number;
    }): import("./other.js").Other;
};
export class Kept {
    size: number;
    protected words: Int32Array;
}
/**
 * @typedef {Object} Shape
 * @property {number} open  what a host reads
 * @property {number} wiring  {@internal} what Cellar's own modules read
 *     on two lines
 */
export type Shape = {
    /**
     * what a host reads
     */
    open: number;
    /**
     * {@internal} what Cellar's own modules read
     * on two lines
     */
    wiring: number;
};
`;

test('the build leaves out every member marked internal and every protected one, its doc too',
    ()=>{
        const kept = /** @type {string} */ (withoutInternal(new Map([['thing.d.ts', DECLARED]]))
            .get('thing.d.ts'));
        assert.match(kept, /take\(\): number;/);
        assert.doesNotMatch(kept, /wire|place|protected|words|wiring|@internal/);
        assert.match(kept, /open: number;/);
        assert.match(kept, /size: number;/);
    });

test('an internal member inlined into another type, on several lines and with no doc, fails the'
    + ' build', ()=>{
    const inlined = `import type { Other } from "./other.js";
export function holder(): {
    thing: {
        take(): number;
        wire(id: number, place: {
            at: number;
            bytes: number;
        }): Other;
    };
};
`;
    assert.throws(()=>withoutInternal(new Map([['thing.d.ts', DECLARED],
        ['holder.d.ts', inlined]])), /holder\.d\.ts still declares an internal member: wire/);
    // The same name of another shape is no copy of it.
    assert.doesNotThrow(()=>withoutInternal(new Map([['thing.d.ts', DECLARED],
        ['holder.d.ts', 'export function holder(): { wire(id: string): void; };\n']])));
});
