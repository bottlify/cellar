/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ordering gate's bodies, one copy for both hosts: node's `node:test`
 * (`ordering.itest.js`, `scripts/ordering-mutants.mjs`) and a cross-origin
 * isolated page in a browser (`scripts/browser-gate.mjs`), whose engine may
 * move what node's does not. The journal's copies are plain loads and stores
 * held in order by an atomic store and load on each side (docs/journal.md,
 * "Memory ordering"). Whether that holds is a question for the processor and
 * the engine, not for this code alone, so the gate asks the machine three
 * things, each with one writer and two readers racing for a while:
 *
 * - plain words and a plain flag, no atomic at all: does this machine move
 *   plain accesses here at all? On x86 it does not, and then the rest can
 *   show nothing; the gate says so rather than pass on it.
 * - a sequence check with no bracket, the copy the journal made before
 *   0.12.2: on a machine that moves loads, it hands on torn copies, which
 *   shows this gate can see what the bracket is for.
 * - the journal itself: it must never hand on a torn record, anywhere.
 *
 * A case answers `{ said, fail?, notMeasured? }` and each host turns that
 * into its own pass, failure or skip.
 */

import { createJournalMemory } from './journal.js';
import { identitiesBytes } from './identity.js';
import { createArena } from './arena.js';
import { createLendingMemory, lendingBytes } from './lending.js';
import { createRingMemory } from './ring.js';

/** @typedef {import('./verdict.fixture.js').Verdict} Verdict */

/**
 * How long each shape races by default: 3 s, enough on an M4 Pro for
 * thousands of torn bare copies. The mutants run it longer: a macOS runner
 * tore a journal with no bracket 3 times in one 3 s race, 3,303 in another.
 */
export const RACE_MS = 3000;
/** How long a mutant's race runs. */
export const MUTANT_RACE_MS = 10_000;
const READERS = 2;
/**
 * A record of many writers' journal: 256 bytes, five lines with its slot's
 * stamp, so a copy is long and most of it lies on lines other than the
 * stamp's, where a load moved past the check meets a lapping writer's bytes.
 */
const SLOT_WORDS = 64;
/**
 * Many writers' mutants race longer: on Neoverse cores (CI's ubuntu arm64)
 * their window tore 0 and 7 times in 10 s races where Apple's tore 1,060.
 */
export const MANY_MUTANT_RACE_MS = 30_000;

const ONE_WRITER = 'the journal never hands on a torn record to readers racing its writer';
const MANY_WRITERS = 'the journal of many writers never hands on a torn record to readers'
    + ' racing them';

/**
 * The journal with its bracket taken out, on each side and on both: the
 * lines cut from `journal.js`. The journal without its bracket must be
 * killed; one side alone is reported, not required, since which side a
 * machine tears without depends on the machine (docs/journal.md). Each runs
 * the one case its lines serve, and is killed only by that case's torn
 * records: a case failing any other way under a mutant is an error of the
 * mutant or the case, not a kill.
 */
export const mutants = [
    { name: 'no bracket', case: ONE_WRITER, cut: ['reader', 'writer'], required: true },
    { name: 'no reader side', case: ONE_WRITER, cut: ['reader'], required: false },
    { name: 'no writer side', case: ONE_WRITER, cut: ['writer'], required: false },
    { name: 'many writers: no bracket', case: MANY_WRITERS, cut: ['slotsReader', 'slotsWriter'],
        required: true },
    { name: 'many writers: no reader side', case: MANY_WRITERS, cut: ['slotsReader'],
        required: false },
    { name: 'many writers: no writer side', case: MANY_WRITERS, cut: ['slotsWriter'],
        required: false },
];

/**
 * Each journal case's matched control and how long its mutants race: the
 * case's shape - its writers, copy length and reads - with no bracket at
 * all. Where it tears, the machine can tear that shape and the case's
 * mutants are judged; where it does not, they are not measured there: a
 * mutant surviving a shape the machine never tears says nothing. The general
 * control (`plain words`) is another shape and cannot stand for them: a
 * Windows ARM64 Chrome tore it and bare copies, yet no lapped slot in 162 M
 * reads.
 *
 * @type {Record<string, { ms: number, control: (ms: number) => Promise<Verdict> }>}
 */
export const mutantCases = {
    [ONE_WRITER]: { ms: MUTANT_RACE_MS, async control(ms){
        const bare = await race('bare', new SharedArrayBuffer(4096), ms);
        return { said: [`bare copies: ${bare.torn} torn of ${bare.read} copies kept`],
            torn: bare.torn, read: bare.read };
    } },
    [MANY_WRITERS]: { ms: MANY_MUTANT_RACE_MS, async control(ms){
        const memory = new SharedArrayBuffer(4 * (128 + 8 * (2 + SLOT_WORDS)));
        const bare = await race('bareSlots', { memory, words: SLOT_WORDS }, ms, 2);
        return { said: [`bare slots: ${bare.torn} torn of ${bare.read} records read,`
            + ` ${bare.missed} lapped as they were read`], torn: bare.torn, read: bare.read };
    } },
};
/** @type {Record<string, string>} */
const SIDES = {
    reader: '            Atomics.store(this.ownWord, 0, 0);\n',
    writer: '            Atomics.load(words, HEAD);\n',
    slotsReader: '            Atomics.store(this.ownWord, 0, 1);\n',
    slotsWriter: '            Atomics.load(words, stamp);\n',
};

/** Each case's matched control by the case's name, as a runner asks for a case. */
export const mutantControls = Object.fromEntries(Object.entries(mutantCases)
    .map(([name, { control }])=>[name, control]));

/** @param {number} torn @param {number} read */
const perMillion = (torn, read)=>`${read > 0 ? (torn * 1e6 / read).toPrecision(2)
    : 'none read, 0'} a million`;

/**
 * One mutant's outcome, by the one rule both runners keep: killed only by its
 * case's torn records; a case failing otherwise, or counting none, is an error
 * of the mutant or the case; and where the case's matched control tore
 * nothing, a mutant not killed is not measured, never survived. `fails` says
 * the run fails for it.
 *
 * @param {{ name: string, required: boolean }} mutant @param {Verdict} verdict
 * @param {Verdict} control the case's matched control on this machine
 */
export function judgeMutant(mutant, verdict, control){
    const torn = verdict.torn ?? 0;
    const killed = torn > 0 && verdict.fail !== undefined;
    const wrong = verdict.torn === undefined
        ? `the case counted no torn records${verdict.fail ? `: ${verdict.fail}` : ''}`
        : !killed && verdict.fail !== undefined
            ? `the case failed, not by torn records: ${verdict.fail}` : undefined;
    const measured = (control.torn ?? 0) > 0;
    const outcome = wrong !== undefined ? `ERROR - ${wrong}` : killed ? 'killed'
        : !measured ? 'not measured - its matched control tore nothing here'
            : mutant.required ? 'SURVIVED' : 'survived (not required)';
    const rates = verdict.read === undefined ? '' : `; ${perMillion(torn, verdict.read)} torn,`
        + ` the matched control ${perMillion(control.torn ?? 0, control.read ?? 0)}`;
    return { fails: wrong !== undefined || measured && !killed && mutant.required,
        line: `${mutant.name}: ${outcome} (${verdict.said.join('; ')}${rates})` };
}

/**
 * `journal.js`'s source with `mutant`'s sides cut. Each side's line must stand
 * in the source exactly once and the cut source must differ from it: else
 * this throws, so a mutant is never the journal as it is, nor a cut of a line
 * the proof does not name.
 *
 * @param {string} code @param {{ name: string, cut: string[] }} mutant
 */
export function cutJournal(code, mutant){
    let cut = code;
    for (const side of mutant.cut)
    {
        const found = cut.split(SIDES[side]).length - 1;
        if (found !== 1)
        {
            throw new Error(`ordering mutants: ${mutant.name}: "${SIDES[side].trim()}" stands`
                + ` ${found} times in journal.js, not once - the mutant does not cut what it`
                + ' names');
        }
        cut = cut.replace(SIDES[side], '');
    }
    if (cut === code || mutant.cut.length === 0)
    {
        throw new Error(`ordering mutants: ${mutant.name}: the cut journal is the journal`);
    }
    return cut;
}

/**
 * Every mutant cut from `code`, or why one does not apply - its lines not
 * standing once, or its case no journal case with a control: a runner proves
 * them all before it races any, on every machine, so a mutant that is the
 * journal as it is fails the run where no race could tell it.
 *
 * @param {string} code
 */
export function cutJournals(code){
    /** @type {string[]} */
    const errors = [];
    const cuts = mutants.map(mutant=>{
        // A mutant names a journal case with a matched control: else its run
        // would meet no control, a configuration error said before any race.
        if (!Object.hasOwn(mutantCases, mutant.case) || !Object.hasOwn(orderingCases, mutant.case))
        {
            errors.push(`ordering mutants: ${mutant.name}: its case "${mutant.case}" is not a`
                + ' journal case with a matched control');
            return code;
        }
        try
        {
            return cutJournal(code, mutant);
        }
        catch (e){
            errors.push(e instanceof Error ? e.message : String(e));
            return code;
        }
    });
    return { cuts, errors };
}

const NODE = typeof process === 'object' && Boolean(process.versions?.node);
const WORKER = new URL('./ordering.worker.fixture.js', import.meta.url);

/**
 * One thread of a race, its answer when it stops: a node worker, or a
 * browser's module worker.
 *
 * @param {{ role: string, memory: unknown, control: SharedArrayBuffer, id?: number }} data
 * @returns {Promise<any>}
 */
async function start(data){
    if (NODE)
    {
        const { Worker } = await import('node:worker_threads');
        return new Promise((resolve, reject)=>{
            const worker = new Worker(WORKER, { workerData: data });
            worker.once('message', resolve);
            worker.once('error', reject);
        });
    }
    return new Promise((resolve, reject)=>{
        const worker = new Worker(WORKER, { type: 'module' });
        worker.onmessage = ({ data: answer })=>{
            worker.terminate();
            resolve(answer);
        };
        worker.onerror = event=>reject(new Error(`ordering worker: ${event.message}`));
        worker.postMessage(data);
    });
}

/**
 * One writer and the readers of a shape over `memory`, for `ms`.
 *
 * @param {string} shape @param {unknown} memory @param {number} ms @param {number} [writers]
 * @param {number} [readerCount]
 * @returns {Promise<{ written: number, read: number, torn: number, missed: number }>}
 */
async function race(shape, memory, ms, writers = 1, readerCount = READERS){
    const control = new SharedArrayBuffer(4);
    const readers = Array.from({ length: readerCount }, ()=>start({ role: `${shape}Reader`, memory,
        control }));
    const writing = Array.from({ length: writers }, (_, id)=>start({ role: `${shape}Writer`, memory,
        control, id }));
    await new Promise(resolve=>setTimeout(resolve, ms));
    Atomics.store(new Int32Array(control), 0, 1);
    const w = await Promise.all(writing);
    const r = await Promise.all(readers);
    return { written: w.reduce((n, x)=>n + x.written, 0), read: r.reduce((n, x)=>n + x.read, 0),
        torn: r.reduce((n, x)=>n + x.torn, 0), missed: r.reduce((n, x)=>n + (x.missed ?? 0), 0) };
}

/**
 * The cases, by name: each races for `ms`. The journals' first, the control
 * last: a host runs the mutants under every case before the control.
 *
 * @type {Record<string, (ms: number) => Promise<Verdict>>} */
export const orderingCases = {
    async [ONE_WRITER](ms){
        const journal = await race('journal', createJournalMemory({ records: 64, bytes: 1 << 12 }),
            ms);
        const said = [`journal: ${journal.torn} torn of ${journal.read} records read,`
            + ` ${journal.written} written`];
        return { said, torn: journal.torn, read: journal.read,
            fail: journal.read === 0 ? 'the readers read no record'
                : journal.torn > 0 ? `${journal.torn} records handed on torn` : undefined };
    },
    async [MANY_WRITERS](ms){
        const ids = { memory: new SharedArrayBuffer(identitiesBytes(2)), at: 0, count: 2 };
        // Eight slots of five lines, the writers lapping them hard, the readers
        // on the slots lapped next.
        const slots = await race('slots', { journal: createJournalMemory({ writers: 2,
            records: 8, slotBytes: SLOT_WORDS * 4 }), ids, words: SLOT_WORDS }, ms, 2);
        const said = [`journal of many writers: ${slots.torn} torn of ${slots.read} records read,`
            + ` ${slots.missed} lapped as they were read, ${slots.written} written`];
        return { said, torn: slots.torn, read: slots.read,
            fail: slots.read === 0 ? 'the readers read no record'
                : slots.torn > 0 ? `${slots.torn} records handed on torn` : undefined };
    },
    async 'a lending never hands on a torn stash to the borrower racing the lender\'s claims'(ms){
        const arena = createArena({ bytes: 1 << 20, most: 1 << 22 });
        const lending = createLendingMemory({ memory: arena.memory,
            at: arena.take(lendingBytes({ slots: 64, stash: 1 << 14 }), 64), slots: 64,
            stash: 1 << 14 });
        const memory = { lending, ring: createRingMemory(1 << 12), from: arena.take(4096, 64),
            ids: { memory: new SharedArrayBuffer(identitiesBytes(2)), at: 0, count: 2 } };
        const lends = await race('lending', memory, ms, 1, 1);
        const said = [`lending: ${lends.torn} torn of ${lends.read} lends read,`
            + ` ${lends.written} lent`];
        return { said, fail: lends.read === 0 ? 'the borrower read no lend'
            : lends.torn > 0 ? `${lends.torn} lends handed on torn` : undefined };
    },
    async ['this machine tears unbracketed copies, so the journal\'s 0 above'
        + ' shows its bracket holding'](ms){
        const plain = await race('plain', new SharedArrayBuffer(4096), ms);
        const said = [`plain words: ${plain.torn} reordered of ${plain.read}`];
        if (plain.torn === 0)
        {
            return { said, notMeasured:
                'not measured: this machine moved no plain access in the control (x86 '
                + 'does not), so the journal\'s 0 does not show its bracket is what holds it' };
        }
        const bare = await race('bare', new SharedArrayBuffer(4096), ms);
        said.push(`no bracket: ${bare.torn} torn of ${bare.read} copies kept`);
        return bare.torn > 0 ? { said } : { said, notMeasured:
            'not measured: this machine reorders plain '
            + `accesses, but no unbracketed copy tore in ${bare.read}` };
    },
};
