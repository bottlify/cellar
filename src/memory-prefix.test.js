/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that ends between any two changes it makes to the run's memory while it
 * places or gives a range, small or a run of pages, its own or another's: its gone
 * leaves every page and block whole - free, or still placed and recorded under an
 * owner whose give or gone frees it - never lost and never given twice. Every
 * Atomics change to the memory is counted, and the thread stops after each count
 * in turn, as a worker terminated there would.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory, openMemory } from './memory.js';

/** A step of the spans that grow here. */
const STEP = 4 * 65536;
const STOPPED = new Error('memory probe: stopped here, as a thread terminated');
const CHANGES = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'xor', 'exchange',
    'compareExchange']);
/** @type {Record<string, Function>} */
const real = Object.fromEntries([...CHANGES].map(name=>[name,
    /** @type {any} */ (Atomics)[name]]));
/**
 * The memory's buffers watched - each the memory had when a view of it was made, as
 * it grows - how many changes are left before the stop, whether it came.
 */
const probe = { buffers: /** @type {Set<ArrayBufferLike>} */ (new Set()), left: -1,
    dead: false };
test.before(()=>{
    for (const name of CHANGES)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any} */ view, /** @type {any[]} */ ...rest)=>{
            if (probe.buffers.has(view.buffer))
            {
                // Dead, it changes nothing more: what a `finally` would do after a
                // throw, a thread terminated never does.
                if (probe.dead)
                {
                    return Atomics.load(view, rest[0]);
                }
                if (probe.left-- === 0)
                {
                    probe.dead = true;
                    throw STOPPED;
                }
            }
            return real[name](view, ...rest);
        };
    }
});
test.after(()=>{
    for (const [name, value] of Object.entries(real))
    {
        /** @type {any} */ (Atomics)[name] = value;
    }
});

/**
 * `work` run with `buffers` watched, stopped after `changes` changes: whether it was.
 *
 * @param {ArrayBufferLike[]} buffers @param {number} changes @param {() => void} work
 */
const stoppedAfter = (buffers, changes, work)=>{
    Object.assign(probe, { buffers: new Set(buffers), left: changes, dead: false });
    try
    {
        work();
    }
    catch (e){
        if (e !== STOPPED)
        {
            throw e;
        }
    }
    finally
    {
        probe.buffers = new Set();
    }
    return probe.dead;
};

/** @typedef {Awaited<ReturnType<typeof createMemory>>} Run */
/** @typedef {ReturnType<typeof openMemory>} Opening */

/**
 * What each case does before (`before`, unwatched: what is placed already) and what the
 * thread that dies does (`work`), given the run, the dying opening and the range placed.
 *
 * `full`: the small ranges' segment is filled first, by the host.
 *
 * @type {Record<string, { before?: (run: Run, owner: Opening) => number, full?: boolean,
 *     work: (dying: Opening, at: number) => void }>}
 */
const CASES = {
    placeRun: { work: dying=>{
        dying.place(600_000);
    } },
    placeSmall: { work: dying=>{
        dying.place(256);
    } },
    giveOwnRun: { before: (run, owner)=>owner.place(600_000), work: (dying, at)=>{
        dying.give(at);
    } },
    giveOwnSmall: { before: (run, owner)=>owner.place(256), work: (dying, at)=>{
        dying.give(at);
    } },
    // Another's: any live thread gives any range.
    giveOthersRun: { before: run=>run.place(600_000), work: (dying, at)=>{
        dying.give(at);
    } },
    // Past the full segment: a page made one of small ranges, one there is, its last grain.
    placeFirstInPage: { full: true, work: dying=>{
        dying.place(256);
    } },
    placeInPage: { full: true, before: (run, owner)=>owner.place(256), work: dying=>{
        dying.place(256);
    } },
    fillPage: { full: true, before: (run, owner)=>placed(owner, 123), work: dying=>{
        dying.place(256);
    } },
    // The page kept, as no other has room; given back, as another has; listed again, as it was
    // full.
    giveLastInPage: { full: true, before: (run, owner)=>owner.place(256), work: (dying, at)=>{
        dying.give(at);
    } },
    givePage: { full: true, before: (run, owner)=>{
        const at = placed(owner, 124);
        const other = placed(owner, 124);
        owner.give(other);
        for (let i = 1; i < 124; i++)
        {
            owner.give(at - i * 512);
        }
        return at;
    }, work: (dying, at)=>{
        dying.give(at);
    } },
    spansGrown: { work: dying=>{
        const spans = dying.spans(STEP, { most: 4 * STEP });
        for (let i = 0; i < 5; i++)
        {
            spans.place(65536);
        }
    } },
    stepOfAnothersSpans: { before: run=>grownOf(/** @type {any} */ (run), 0), work: (dying, at)=>{
        const spans = dying.spansAt(at);
        for (let i = 0; i < 5; i++)
        {
            spans.place(65536);
        }
    } },
    stepGivenBack: { before: (run, owner)=>grownOf(owner, 5), work: (dying, at)=>later(()=>{
        dying.spansAt(at).giveIfPlaced(-1);
    }) },
    stepOfAnothersGivenBack: { before: run=>grownOf(/** @type {any} */ (run), 5),
        work: (dying, at)=>later(()=>{
            dying.spansAt(at).giveIfPlaced(-1);
        }) },
    giveOfSpansGrown: { before: (run, owner)=>grownOf(owner, 5), work: (dying, at)=>{
        dying.give(at);
    } },
    giveOfFullPage: { full: true, before: (run, owner)=>placed(owner, 124), work: (dying, at)=>{
        dying.give(at);
    } },
};
/**
 * Spans of `owner`'s that grow, `count` of 64 KiB placed in them and given back, so the steps they
 * took are empty: where they are.
 *
 * @param {Opening} owner @param {number} count
 */
function grownOf(owner, count){
    const spans = owner.spans(STEP, { most: 4 * STEP });
    const places = Array.from({ length: count }, ()=>spans.place(65536));
    places.forEach(at=>spans.give(at));
    // Seen empty: the clock of each begins.
    spans.giveIfPlaced(-1);
    return spans.memory.at;
}
/** `work` a minute later, by the clock steps are given back on. @param {() => void} work */
function later(work){
    const now = Date.now;
    Date.now = ()=>now() + 60_000;
    try
    {
        work();
    }
    finally
    {
        Date.now = now;
    }
}
/** `count` small ranges of `owner`'s: the last. @param {Opening} owner @param {number} count */
function placed(owner, count){
    let at = -1;
    for (let i = 0; i < count; i++)
    {
        at = owner.place(256);
    }
    return at;
}

for (const [name, { before, full, work }] of Object.entries(CASES))
{
    test(`a thread stopped after every change it makes in ${name}: its gone leaves every page`
        + ' and block whole', async()=>{
        /** @type {string[]} */
        const broken = [];
        let stop = 0;
        for (;; stop++)
        {
            const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 4, small: 65536 });
            full && placed(/** @type {any} */ (run), 128);
            const opened = run.memory.buffer;
            const free = run.figures().pages.free;
            const small = run.figures().places.small.used;
            const dying = openMemory(run.memory);
            const at = before?.(run, dying) ?? -1;
            if (!stoppedAfter([opened, run.memory.buffer], stop, ()=>work(dying, at)))
            {
                run.close();
                break;
            }
            try
            {
                run.identities.gone(dying.identity.id);
                // A range of the host's that the dead was giving: given now, or still
                // its own to give.
                if (name === 'giveOthersRun' || name.startsWith('stepOfAnothers'))
                {
                    try
                    {
                        run.give(at);
                    }
                    catch (e){
                        assert.match(String(e), /no range placed/, `${name}@${stop}`);
                    }
                }
                const after = run.figures();
                assert.deepEqual([after.pages.free, after.places.small.used, after.places.runs],
                    [free, small, 0], `${name}@${stop}: every page and block free`);
                // And the memory goes on: a run and a block placed and given again.
                run.give(run.place(600_000));
                run.give(run.place(256));
                // Past the full segment one page is kept for the next small range.
                assert.equal(run.figures().pages.free, full ? free - 1 : free,
                    `${name}@${stop}: again`);
            }
            catch (e){
                broken.push(`${stop}: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`);
            }
            run.close();
        }
        assert.ok(stop > 0, `${name} made no change to stop after`);
        assert.deepEqual(broken, [], `${name}: ${stop} changes`);
    });
}
