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
 * And the ring of many writers (`words.js`): guest writers in generated wasm
 * and a JS writer racing its one reader, every record checked whole, at the
 * place its writer reserved and next of its writer - its tear, a reader
 * reaching a record its writer has not finished, needs no reordering either.
 *
 * And the stamps (`stamps.js`): markers on two threads racing a taker, no mark
 * done before a take ever missed by it (`stamps-race.fixture.js`); their loss,
 * a mark's stores landing after a take passed the page, needs no reordering.
 *
 * And the frame table's 8-byte entries (`frame-table.js`): a writer remapping
 * them while readers race it, each reading every frame in JS (`placeOf`, an
 * `Atomics.load` of the entry) and by a generated wasm `i64.load`, neither
 * ever given a place half of one mapping and half of another. Its tear needs
 * no reordering - a reader between the writer's two stores is enough - so its
 * matched control tears on any machine.
 *
 * And a space's end (`space-ends-race.fixture.js`): a thread that ends spaces, whose words'
 * place is another's at once, races two that take the lock of any space they find. Its tear, a
 * look come late, needs no reordering.
 *
 * A case answers `{ said, fail?, notMeasured? }` and each host turns that
 * into its own pass, failure or skip.
 */

import { createJournalMemory } from './journal.js';
import { identitiesBytes } from './identity.js';
import { createArena } from './arena.js';
import { createLendingMemory, lendingBytes } from './lending.js';
import { createRingMemory } from './ring.js';
import { FRAME_BYTES, mapFrame } from './frame-table.js';
import { createStampsTable, stampsTableBytes } from './stamps.js';
import { RACE_PAGES, raceMemory } from './stamps-race.fixture.js';
import { endsMemory } from './space-ends-race.fixture.js';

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
/** The ring of many writers' writers: a JS writer and two guests in wasm. */
const MANY_RING_WRITERS = 3;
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
const MANY_RING = 'the ring of many writers never hands on a record not whole, in its place and'
    + ' order, guest writers in wasm and a JS writer racing its reader';
const STAMPS = 'stamps never lose a mark done before a take, two threads marking the same pages'
    + ' while a third takes';
/**
 * The marks the stamps' taker must find begun during the take before it - a mark and
 * a take met - or the race showed nothing.
 */
const STAMPS_MET = 1000;
/** The stamps' markers. */
const STAMPS_MARKERS = 2;
const WIDE = 'an 8-byte frame table never gives a reader a place half of one mapping and half of'
    + ' another, readers in JS and in wasm racing a writer that remaps it';
const ENDS = 'a space that ended is written by no thread that looked at it before, two short of'
    + ' pages racing one that ends spaces and gives their words\' place away';
/** The frames of others the lookers must put out, or the race showed nothing. */
const ENDS_MET = 100;
/** The wide table's frames, and the null frame its entries were made whole at. */
export const WIDE_FRAMES = 64;
export const WIDE_NULL = 15 * FRAME_BYTES;
/**
 * The two places the wide case's writer maps frame `frame` to, apart in both
 * halves of their delta, so a mix of the two is neither.
 *
 * @param {number} frame @param {number} which  0 or 1
 */
export const widePlace = (frame, which)=>(which === 0 ? 4 * 2 ** 32 + (frame + 1) * FRAME_BYTES
    : 9 * 2 ** 32 + (frame + 100) * FRAME_BYTES);
/**
 * The wide case's memory: a shared wasm memory whose first bytes are a table of
 * 8-byte entries, each frame mapped to its first place before anyone reads.
 */
const wideMemory = ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const table = new BigInt64Array(memory.buffer, 0, WIDE_FRAMES);
    for (let frame = 0; frame < WIDE_FRAMES; frame++)
    {
        mapFrame(table, WIDE_NULL, frame, widePlace(frame, 0));
    }
    return memory;
};

/**
 * The journal with its bracket taken out, on each side and on both: the
 * lines cut from `journal.js`; and the wide frame table's writer with its
 * FRAME_CHECK on the low half taken out, the line cut from `frame-table.js`.
 * The journal without its bracket must be killed, and the wide table without
 * its FRAME_CHECK; one journal side alone is reported, not required, since which
 * side a machine tears without depends on the machine (docs/journal.md). Each runs
 * the one case its lines serve, and is killed only by that case's torn
 * records: a case failing any other way under a mutant is an error of the
 * mutant or the case, not a kill.
 *
 * @type {{ name: string, case: string, cut: string[], required: boolean }[]}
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
    { name: 'wide table: the high half stored before FRAME_CHECK', case: WIDE,
        cut: ['wideCheck'], required: true },
    { name: 'many-writer ring: the guest publishes a record\'s length before its body',
        case: MANY_RING, cut: ['guestPublishFirst'], required: true },
    { name: 'many-writer ring: the reader leaves the bytes it consumed', case: MANY_RING,
        cut: ['ringUncleared'], required: true },
    { name: 'stamps: a mark does not look at the clock again', case: STAMPS,
        cut: ['stampsRecheck'], required: true },
    { name: 'stamps: a page\'s word stored, not raised', case: STAMPS, cut: ['stampsPage'],
        required: true },
    { name: 'stamps: a block\'s word stored, not raised', case: STAMPS, cut: ['stampsBlock'],
        required: true },
    { name: 'stamps: a top\'s word stored, not raised', case: STAMPS, cut: ['stampsTop'],
        required: true },
    // A mark that finds its pages at the stamp raises nothing, as whoever raised them
    // raised the coarser words first; a page raised before them breaks that.
    { name: 'stamps: a mark raises its pages before their tops and blocks', case: STAMPS,
        cut: ['stampsFinestFirst'], required: true },
    { name: 'a space\'s end: a thread does not say that it looks', case: ENDS,
        cut: ['endsLook'], required: true },
    { name: 'a space\'s end: done with no look asked after', case: ENDS, cut: ['endsAsk'],
        required: true },
];

/**
 * The stamps' race (`stamps-race.fixture.js`), over stamps or, `bare`, the shape
 * written by hand with nothing that keeps a mark: its verdict.
 *
 * @param {number} ms @param {boolean} bare
 * @returns {Promise<Verdict>}
 */
const stampsRace = async(ms, bare)=>{
    const memory = raceMemory(bare ? undefined
        : createStampsTable({ pages: RACE_PAGES, memory: new SharedArrayBuffer(stampsTableBytes({
            pages: RACE_PAGES })), at: 0 }));
    const raced = await race(bare ? 'stampsBare' : 'stamps', memory, ms, STAMPS_MARKERS, 1);
    const said = [`${bare ? 'bare stamps' : 'stamps'}: ${raced.torn} pages lost in ${raced.read}`
        + ` takes, ${raced.written} marks, ${raced.met} met a take`];
    // The control tears or not, and fails nothing: its tear says the race can see a loss.
    if (bare)
    {
        return { said, torn: raced.torn, read: raced.read };
    }
    if (raced.torn > 0)
    {
        return { said, torn: raced.torn, read: raced.read,
            fail: `${raced.torn} pages marked before a take listed by none` };
    }
    // A race in which marks met too few takes says nothing: not measured, never passed -
    // and no torn count, so a mutant run under it is an error, never survived by luck.
    return raced.met < STAMPS_MET ? { said, read: raced.read, notMeasured: `not measured:`
        + ` ${raced.met} marks met a take in ${ms} ms, fewer than ${STAMPS_MET}: the race`
        + ' showed nothing' } : { said, torn: 0, read: raced.read };
};

/**
 * The memory of the ring of many writers' case: a ring in a shared wasm memory,
 * the guests' and the JS writer's, its guests publishing each length first where
 * `publishFirst` (the matched control), as the guest fixture says where not given
 * (the case, which its mutant cuts there).
 *
 * @param {boolean} [publishFirst]
 */
const manyRing = publishFirst=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    return { memory, publishFirst,
        ring: createRingMemory({ mode: 'writers', capacity: 4096, memory, at: 0 }) };
};
/**
 * The places past its fourth lap the ring of many writers' reader must meet
 * the writers' front at (`reading`), or the race showed nothing: each meeting
 * reads a length word an earlier lap wrote, so a reader leaving its bytes
 * uncleared is caught at the first, by the case's design. The race still runs
 * its time, for the guest publishing a length before its body, whose tear
 * needs the reader inside a write's few stores.
 */
const MANY_RING_FRONTS = 100;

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
 * `reordering`: its tear needs a machine that moves plain accesses, so off one
 * (x86) its mutants are not raced at all; the wide table's needs none.
 *
 * @type {Record<string, { ms: number, reordering: boolean,
 *     control: (ms: number) => Promise<Verdict> }>}
 */
export const mutantCases = {
    [ONE_WRITER]: { ms: MUTANT_RACE_MS, reordering: true, async control(ms){
        const bare = await race('bare', new SharedArrayBuffer(4096), ms);
        return { said: [`bare copies: ${bare.torn} torn of ${bare.read} copies kept`],
            torn: bare.torn, read: bare.read };
    } },
    [MANY_WRITERS]: { ms: MANY_MUTANT_RACE_MS, reordering: true, async control(ms){
        const memory = new SharedArrayBuffer(4 * (128 + 8 * (2 + SLOT_WORDS)));
        const bare = await race('bareSlots', { memory, words: SLOT_WORDS }, ms, 2);
        return { said: [`bare slots: ${bare.torn} torn of ${bare.read} records read,`
            + ` ${bare.missed} lapped as they were read`], torn: bare.torn, read: bare.read };
    } },
    [MANY_RING]: { ms: MUTANT_RACE_MS, reordering: false, async control(ms){
        const bare = await race('manyRing', manyRing(true), ms, MANY_RING_WRITERS, 1);
        return { said: [`guests publishing each length before its body: ${bare.torn} torn of`
            + ` ${bare.read} records read, the writers' front met at ${bare.fronts} places in`
            + ` ${bare.laps} laps`], torn: bare.torn, read: bare.read };
    } },
    [STAMPS]: { ms: MUTANT_RACE_MS, reordering: false, control: ms=>stampsRace(ms, true) },
    [ENDS]: { ms: MUTANT_RACE_MS, reordering: false, async control(ms){
        const bare = await race('endsBare', await endsMemory(), ms);
        return { said: [`looks at spaces not said: ${bare.torn} late of ${bare.read}`],
            torn: bare.torn, read: bare.read };
    } },
    [WIDE]: { ms: MUTANT_RACE_MS, reordering: false, async control(ms){
        const bare = await race('wideBare', wideMemory(), ms);
        return { said: [`wide entries stored high half first, no FRAME_CHECK: ${bare.torn} torn`
            + ` of ${bare.read} reads`], torn: bare.torn, read: bare.read };
    } },
};
/**
 * A mark's raise of the words of one level (`stamps.js`: from word `at` - the pages',
 * the blocks' or the tops' - each word over 2^`shift` pages, from page `from`) made a
 * store, so a word of it may go back.
 *
 * @param {string} at @param {string} shift @param {string} from
 */
const storedAt = (at, shift, from)=>({ file: 'stamps.js',
    line: `                    raiseLevel(words, ${at}, ${shift}, ${from}, last, stamp);\n`,
    with: `                    for (let word = ${from} >>> ${shift}; word <= last >>> ${shift};`
        + ` word++) Atomics.store(words, ${at} + word, stamp);\n` });
/**
 * Each side a mutant cuts: a line of a file, taken out, or put `with` another.
 *
 * @type {Record<string, { file: string, line: string, with?: string }>}
 */
const SIDES = {
    reader: { file: 'journal.js', line: '            Atomics.store(this.ownWord, 0, 0);\n' },
    writer: { file: 'journal.js',
        line: '            waited = Atomics.load(words, SLEEPS) !== 0;\n' },
    slotsReader: { file: 'journal.js', line: '            Atomics.store(this.ownWord, 0, 1);\n' },
    slotsWriter: { file: 'journal.js',
        line: '            waits = Atomics.load(words, SLEEPS) !== 0;\n' },
    wideCheck: { file: 'frame-table.js',
        line: '            Atomics.or(words, frame * 2, CHANGING);\n' },
    guestPublishFirst: { file: 'words-guest.fixture.js', line: 'const PUBLISH_FIRST = false;\n',
        with: 'const PUBLISH_FIRST = true;\n' },
    ringUncleared: { file: 'words.js', line: '                    bytes.fill(0, at, end);\n' },
    stampsRecheck: { file: 'stamps.js',
        line: '            if (now === stamp && stamp !== 0)\n',
        with: '            if (stamp !== 0)\n' },
    endsLook: { file: 'pages.js',
        line: '            looks.enter(looks.join());\n            return true;\n',
        with: '            return false;\n' },
    endsAsk: { file: 'pages.js',
        line: '        looksPassed: ticket=>looks.passed(ticket, identity.place - 1),\n',
        with: '        looksPassed: ()=>true,\n' },
    stampsPage: storedAt('this.#pageWords', '0', 'page'),
    stampsBlock: storedAt('this.#blocks', 'BLOCK_SHIFT', 'first'),
    stampsTop: storedAt('this.#tops', 'TOP_SHIFT', 'first'),
    stampsFinestFirst: { file: 'stamps.js',
        line: '                    raiseLevel(words, this.#tops, TOP_SHIFT, first, last, stamp);\n',
        with: '                    raiseLevel(words, this.#pageWords, 0, page, last, stamp);\n'
            + '                    raiseLevel(words, this.#tops, TOP_SHIFT, first, last,'
            + ' stamp);\n' },
};

/** The source file a mutant cuts. @param {{ cut: string[] }} mutant */
export const fileOf = mutant=>SIDES[mutant.cut[0]].file;

/** Each case's matched control by the case's name, as a runner asks for a case. */
export const mutantControls = Object.fromEntries(Object.entries(mutantCases)
    .map(([name, { control }])=>[name, control]));

/**
 * Races a required mutant may take in all. Some tears show once or twice in a race
 * (on GitHub's ARM runner a stamps mutant lost one page in 1-2 million takes, a race
 * making 5 million; the ring's guest one or two records): a survivor is raced again
 * until one race kills it, so a rare tear fails the gate only where it never shows.
 */
export const MUTANT_RACES = 6;

/**
 * Whether a mutant's race is run again: required, its matched control tore here,
 * and it tore nothing with no other failure.
 * @param {{ required: boolean }} mutant @param {Verdict} verdict @param {Verdict} control
 */
export const raceAgain = (mutant, verdict, control)=>mutant.required
    && (control.torn ?? 0) > 0 && verdict.torn === 0 && verdict.fail === undefined;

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
 * The source of the file `mutant` cuts (`fileOf`) with its sides cut. Each
 * side's line must stand in the source exactly once and the cut source must
 * differ from it: else this throws, so a mutant is never the code as it is,
 * nor a cut of a line the proof does not name.
 *
 * @param {string} code @param {{ name: string, cut: string[] }} mutant
 */
export function cutSource(code, mutant){
    let cut = code;
    for (const side of mutant.cut)
    {
        const { file, line, with: instead = '' } = SIDES[side];
        const found = cut.split(line).length - 1;
        if (found !== 1 || file !== fileOf(mutant))
        {
            throw new Error(`ordering mutants: ${mutant.name}: "${line.trim()}" stands`
                + ` ${found} times in ${file}, not once - the mutant does not cut what it`
                + ' names');
        }
        cut = cut.replace(line, instead);
    }
    if (cut === code || mutant.cut.length === 0)
    {
        throw new Error(`ordering mutants: ${mutant.name}: the cut source is the source`);
    }
    return cut;
}

/**
 * Every mutant cut from its file's source (`read(file)`), or why one does not
 * apply - its lines not standing once, or its case no case with a control: a
 * runner proves them all before it races any, on every machine, so a mutant
 * that is the code as it is fails the run where no race could tell it.
 *
 * @param {(file: string) => string} read
 */
export function cutSources(read){
    /** @type {string[]} */
    const errors = [];
    const cuts = mutants.map(mutant=>{
        const code = read(fileOf(mutant));
        // A mutant names a case with a matched control: else its run would meet
        // no control, a configuration error said before any race.
        if (!Object.hasOwn(mutantCases, mutant.case) || !Object.hasOwn(orderingCases, mutant.case))
        {
            errors.push(`ordering mutants: ${mutant.name}: its case "${mutant.case}" is not a`
                + ' case with a matched control');
            return code;
        }
        try
        {
            return cutSource(code, mutant);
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
 * One writer and the readers of a shape over `memory`, for `ms` at the most: a
 * thread that stops the race (the ring's reader, at a record wrong) ends it sooner.
 *
 * @param {string} shape @param {unknown} memory @param {number} ms @param {number} [writers]
 * @param {number} [readerCount]
 * @returns {Promise<{ written: number, read: number, torn: number, missed: number,
 *     fronts: number, laps: number, met: number }>}
 */
async function race(shape, memory, ms, writers = 1, readerCount = READERS){
    const control = new SharedArrayBuffer(4);
    const stop = new Int32Array(control);
    const readers = Array.from({ length: readerCount }, (_, id)=>start({ role: `${shape}Reader`,
        memory, control, id }));
    const writing = Array.from({ length: writers }, (_, id)=>start({ role: `${shape}Writer`, memory,
        control, id }));
    for (const end = performance.now() + ms; Atomics.load(stop, 0) === 0
        && performance.now() < end;)
    {
        await new Promise(resolve=>setTimeout(resolve, Math.min(20, end - performance.now())));
    }
    Atomics.store(stop, 0, 1);
    const w = await Promise.all(writing);
    const r = await Promise.all(readers);
    /** @param {Record<string, number>[]} all @param {string} key */
    const sum = (all, key)=>all.reduce((n, x)=>n + (x[key] ?? 0), 0);
    return { written: sum(w, 'written'), read: sum(r, 'read'),
        torn: sum(w, 'torn') + sum(r, 'torn'),
        missed: sum(r, 'missed'), fronts: sum(r, 'fronts'), laps: sum(r, 'laps'),
        met: sum(r, 'met') };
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
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
            count: 2 };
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
        const memory = { lending, ring: createRingMemory({ capacity: 1 << 12 }),
            from: arena.take(4096, 64),
            ids: { memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
                count: 2 } };
        const lends = await race('lending', memory, ms, 1, 1);
        const said = [`lending: ${lends.torn} torn of ${lends.read} lends read,`
            + ` ${lends.written} lent`];
        return { said, fail: lends.read === 0 ? 'the borrower read no lend'
            : lends.torn > 0 ? `${lends.torn} lends handed on torn` : undefined };
    },
    async [MANY_RING](ms){
        const many = await race('manyRing', manyRing(), ms, MANY_RING_WRITERS, 1);
        const said = [`ring of many writers: ${many.torn} torn or out of place of ${many.read}`
            + ` records read, ${many.written} written, the writers' front met at`
            + ` ${many.fronts} places in ${many.laps} laps`];
        return { said, torn: many.torn, read: many.read,
            fail: many.torn > 0 ? `${many.torn} records handed on torn or out of place`
                : many.fronts < MANY_RING_FRONTS ? `the reader met the writers' front past its`
                    + ` fourth lap at ${many.fronts} places in ${ms} ms, fewer than`
                    + ` ${MANY_RING_FRONTS}: the race showed nothing` : undefined };
    },
    [STAMPS]: ms=>stampsRace(ms, false),
    async [ENDS](ms){
        const ends = await race('ends', await endsMemory(), ms);
        // On a loaded machine the threads meet seldom: raced again, all of it counted, not failed.
        for (let more = 0; more < 4 && ends.torn === 0 && ends.met < ENDS_MET; more++)
        {
            const again = await race('ends', await endsMemory(), ms);
            ends.torn += again.torn;
            ends.read += again.read;
            ends.written += again.written;
            ends.met += again.met;
        }
        const said = [`spaces ended: ${ends.torn} written or met after of ${ends.written}, looked`
            + ` for room ${ends.read} times, ${ends.met} frames put out for others`];
        return { said, torn: ends.torn, read: ends.read,
            fail: ends.torn > 0 ? `${ends.torn} looks came late to a space that had ended`
                : ends.met < ENDS_MET ? `${ends.met} frames put out for others: the race showed`
                    + ' nothing' : undefined };
    },
    async [WIDE](ms){
        const wide = await race('wide', wideMemory(), ms);
        const said = [`wide table: ${wide.torn} torn of ${wide.read} reads, ${wide.written}`
            + ' remaps'];
        return { said, torn: wide.torn, read: wide.read,
            fail: wide.read === 0 ? 'the readers read no place'
                : wide.torn > 0 ? `${wide.torn} places half of one mapping and half of another`
                    : undefined };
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
