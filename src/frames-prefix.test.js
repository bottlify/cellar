/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread can end between any two of its stores. For every operation an opening
 * makes - a map, a map that evicts, a read back, a pin that reads back, an
 * eviction, a trim and its evictions, an unmap of one frame and of all, a settle
 * giving a page back, a discard (of a frame resident and of one on the disk), an
 * offer, an offer taken for room, a reclaim, a range given a source, a fill from
 * it (of a clean frame, of a run, of one its program may write), a clean frame put
 * out and one taken for room, a chunk's state page made and given back, and a
 * `gone` itself - the opening is stopped after its
 * N-th change of the space's memory, for every N up to all it makes: every
 * Atomics store, add, sub, and, or, xor, exchange and compareExchange on that
 * memory counts, and from the stop on none goes through, nor a notify or a wait.
 * No `finally` lets go of anything, as for a worker terminated. Then another
 * opening says it gone, and the space must be whole and go on.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES } from './frame-table.js';
import { STOPPED, fileByte, fileSource, keeperFile, openSpace, spaceOf,
    whole } from './frames.fixture.js';

const F = FRAME_BYTES;
/**
 * The space: 8 frames, one chunk of state; two chunks for the cases that make and
 * give back a chunk's state page (`frames` in `WORKS`). A space's size costs every
 * stop of a repair a walk of its chunks.
 */
const FRAMES = 8;
const TWO_CHUNKS = 4104;
/** A frame of the second chunk. */
const FAR = 4100;

const CHANGES = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'xor', 'exchange',
    'compareExchange']);
/** @type {Record<string, Function>} */
const real = Object.fromEntries([...CHANGES, 'notify', 'wait', 'load'].map(name=>[name,
    /** @type {any} */ (Atomics)[name]]));
/**
 * Whose memory counts - each buffer a view of it was made over, as it grows - whether
 * the stop is set, and how many changes are left before it.
 */
const probe = { buffers: /** @type {Set<ArrayBufferLike>} */ (new Set()), left: -1,
    dead: false };
/** @param {ArrayBufferView} view */
const watched = view=>probe.buffers.has(view.buffer);
test.before(()=>{
    for (const name of CHANGES)
    {
        /** @param {any} view @param {number} at @param {any[]} rest */
        const stopping = (view, at, ...rest)=>{
            if (watched(view))
            {
                if (probe.dead)
                {
                    return real.load(view, at);
                }
                if (probe.left-- === 0)
                {
                    probe.dead = true;
                    throw STOPPED;
                }
            }
            return real[name](view, at, ...rest);
        };
        /** @type {any} */ (Atomics)[name] = stopping;
    }
    /** @type {any} */ (Atomics).notify = (/** @type {any} */ view, /** @type {any[]} */ ...rest)=>
        (watched(view) && probe.dead ? 0 : real.notify(view, ...rest));
    /** @type {any} */ (Atomics).wait = (/** @type {any} */ view, /** @type {any[]} */ ...rest)=>{
        if (probe.buffers.size > 0 && probe.dead)
        {
            throw STOPPED;
        }
        return real.wait(view, ...rest);
    };
});
test.after(()=>{
    for (const [name, value] of Object.entries(real))
    {
        /** @type {any} */ (Atomics)[name] = value;
    }
});

/**
 * Runs `work` with the space's memory watched, stopped after `changes` changes:
 * whether it was stopped.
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

/**
 * The buffers views of the space's memory may be over: each opening's views lie
 * over the buffer the memory had when it was opened, and the memory hands out a
 * buffer of its own now and then.
 *
 * @param {Space} s @param {Opening[]} openings
 */
const buffersOf = (s, ...openings)=>[s.table.buffer, s.memory.buffer,
    ...openings.map(one=>one.table.buffer)];

/** The opening the `gone` case's dying one says gone. */
let firstGone = 0;

/** The source of frames 5 and 6, every opening's here; frame 6 its program may write. */
const { source } = fileSource(frame=>frame === 6);
/**
 * Frames 5 and 6 given the source by both openings, `filled` of them filled.
 *
 * @param {Space} s @param {Opening} dead @param {number[]} [filled]
 */
const sourced = (s, dead, filled = [])=>{
    assert.equal(s.space.source(5 * F, 2 * F, source), 'ok');
    assert.equal(dead.space.source(5 * F, 2 * F, source), 'ok');
    for (const frame of filled)
    {
        s.read(frame * F);
    }
};

/** @typedef {Awaited<ReturnType<typeof spaceOf>>} Space */
/** @typedef {ReturnType<typeof openSpace>} Opening */

/**
 * Pages free on both sides of frame 1's and one past frame 2's, and a run of two asked. What
 * follows the end of the one that moves it: the frames settled, the run let go of before
 * (`dropped`) or after.
 *
 * @param {Space} s @param {boolean} dropped
 */
const cutRun = (s, dropped)=>{
    assert.equal(s.space.unmap(0, F), true);
    s.space.settle();
    s.pages.askRun(2);
    return ()=>{
        dropped && s.pages.dropRun();
        for (let turn = 0; turn < 4; turn++)
        {
            s.space.settle();
        }
        dropped || s.pages.dropRun();
        assert.equal(/** @type {any} */ (s.space.figures()).evicting, 0, 'none left unmapped');
    };
};
/** Settles until the run asked is made. @param {Space} s @param {Opening} dead */
const movesFrame = (s, dead)=>{
    for (let turn = 0; turn < 4; turn++)
    {
        dead.space.settle();
    }
};

/**
 * The operations, each with what is made before it (outside the stop) and what it
 * does: `s` the living opening, `dead` the one stopped.
 *
 * `pinned`, the range its pins lie on; `source`, whether frames 5 and 6 are a source's.
 *
 * @type {Record<string, { before?: (s: Space, dead: Opening) => (() => void) | void,
 *     work: (s: Space, dead: Opening) => void, pinned?: [number, number],
 *     source?: boolean, frames?: number, filed?: boolean }>}
 */
const WORKS = {
    map: { work: (s, dead)=>{
        dead.space.map(4 * F, 2 * F);
    } },
    mapEvicting: { work: (s, dead)=>{
        dead.space.map(3 * F, 5 * F);
    } },
    restore: { before: s=>{
        s.space.evictNow(F, F);
    }, work: (s, dead)=>{
        dead.space.fault(1);
    } },
    pinRestore: { before: s=>{
        s.space.evictNow(F, F);
    }, work: (s, dead)=>{
        dead.space.pin(F, F);
        dead.space.release(F, F);
    } },
    evict: { work: (s, dead)=>{
        dead.space.evictNow(F, F);
    } },
    evictCold: { work: (s, dead)=>{
        dead.space.trim(64);
        dead.space.evictCold(64);
    } },
    takeResident: { before: s=>{
        assert.equal(s.space.map(3 * F, F), 'ok');
    }, work: (s, dead)=>{
        dead.space.takeResident(2 * F, 2 * F);
    } },
    unmap: { work: (s, dead)=>{
        dead.space.unmap(F, F);
    } },
    unmapAll: { work: (s, dead)=>{
        dead.space.unmap(0, 8 * F);
    } },
    discard: { work: (s, dead)=>{
        dead.space.discard(F, F);
    } },
    discardOnDisk: { before: s=>{
        s.space.evictNow(F, F);
    }, work: (s, dead)=>{
        dead.space.discard(F, F);
    } },
    offer: { work: (s, dead)=>{
        dead.space.offer(F, 2 * F);
    } },
    // The RAM short of a page: the frame offered is the one taken.
    offerTaken: { before: s=>{
        s.space.offer(2 * F, F);
    }, work: (s, dead)=>{
        dead.space.map(3 * F, 4 * F);
    } },
    reclaim: { before: s=>{
        s.space.offer(F, 2 * F);
    }, work: (s, dead)=>{
        dead.space.reclaim(F, 2 * F);
    } },
    // A page waiting for quiet: a thread was inside its section as frame 2 was
    // unmapped, and has left since.
    settle: { before: s=>{
        const slot = s.quiet.join();
        s.quiet.enter(slot);
        s.space.unmap(2 * F, F);
        s.quiet.leave(slot);
    }, work: (s, dead)=>{
        dead.space.settle();
    } },
    source: { source: true, work: (s, dead)=>{
        dead.space.source(5 * F, 2 * F, source);
    } },
    fill: { source: true, before: (s, dead)=>{
        sourced(s, dead);
    }, work: (s, dead)=>{
        dead.space.fault(5);
    } },
    fillWritable: { source: true, before: (s, dead)=>{
        sourced(s, dead);
    }, work: (s, dead)=>{
        dead.space.fault(6);
    } },
    fillRun: { source: true, pinned: [5 * F, 2 * F], before: (s, dead)=>{
        sourced(s, dead);
    }, work: (s, dead)=>{
        dead.space.pin(5 * F, 2 * F);
        dead.space.release(5 * F, 2 * F);
    } },
    cleanOut: { source: true, before: (s, dead)=>{
        sourced(s, dead, [5]);
    }, work: (s, dead)=>{
        dead.space.evictNow(5 * F, F);
    } },
    // The RAM short of a page, every frame used since the last trim but the clean
    // frame 5: the one the clock takes, with nothing written.
    cleanTaken: { source: true, before: (s, dead)=>{
        sourced(s, dead, [5, 6]);
        s.space.trim(64);
        for (const frame of [0, 1, 2, 6])
        {
            s.read(frame * F);
        }
    }, work: (s, dead)=>{
        dead.space.map(3 * F, 2 * F);
    } },
    // Frame 1 lies between two pages free apart, and a run of two is asked: it is unmapped and
    // moved to the page past the run. What the dead one left half way is finished with the run
    // still asked (`moveAside`), and with the run let go of (`moveDropped`), the page file there
    // or not (`moveUnfiled`, `moveUnfiledDropped`).
    moveAside: { before: s=>cutRun(s, false), work: movesFrame },
    moveDropped: { before: s=>cutRun(s, true), work: movesFrame },
    moveUnfiled: { filed: false, before: s=>cutRun(s, false), work: movesFrame },
    moveUnfiledDropped: { filed: false, before: s=>cutRun(s, true), work: movesFrame },
    // The first frame of a chunk mapped: its state page made.
    stateMade: { frames: TWO_CHUNKS, work: (s, dead)=>{
        dead.space.map(FAR * F, F);
    } },
    // The one recovering dies too: an opening stopped half way through a map holding
    // the lock, and the one saying it gone stopped in turn; the living one says both
    // gone, the one that died first last - its lock met on the way is repaired there,
    // as the host fenced it when it learnt it ended.
    gone: { before: s=>{
        const first = openSpace(s.memory, s.table.length, 6, keeperFile(s.keeper),
            { stop: { at: 'pages.placed' } });
        assert.throws(()=>first.space.map(4 * F, 2 * F), STOPPED);
        assert.equal(s.space.figures().lockedBy, first.space.id);
        s.identities.fence(first.space.id);
        firstGone = first.space.id;
        return ()=>{
            s.space.gone(first.space.id);
        };
    }, work: (s, dead)=>{
        dead.space.gone(firstGone);
    } },
};

for (const [name, { before, work, pinned = [F, F], source: sourcing, frames = FRAMES,
    filed = true }]
    of Object.entries(WORKS))
{
    test(`an opening stopped after every change it makes in ${name}: gone leaves the space`
        + ' whole', async()=>{
        /** @type {string[]} */
        const broken = [];
        let stop = 0;
        for (;; stop++)
        {
            const s = await spaceOf(frames, 6, filed ? {} : { wrap: ()=>null });
            assert.equal(s.space.map(0, 3 * F), 'ok');
            s.write(F + 5, 9);
            const dead = openSpace(s.memory, frames, 6, filed ? keeperFile(s.keeper) : null);
            const after = before?.(s, dead);
            if (!stoppedAfter(buffersOf(s, dead), stop, ()=>work(s, dead)))
            {
                name.startsWith('move') && assert.equal(/** @type {any} */ (
                    s.space.figures()).movedAside, 1, `${name}: frame 1 moved`);
                break;
            }
            try
            {
                s.space.gone(dead.space.id);
                after?.();
                // The pins it took are its host's to let go of, as it keeps the loans
                // its threads made; gone shows them.
                if (s.space.figures().pinsNow > 0)
                {
                    // A pin of a run cut short holds some of its frames: each let go of.
                    assert.equal(s.space.figures().pinsAtGone, s.space.figures().pinsNow);
                    for (let at = pinned[0]; at < pinned[0] + pinned[1]; at += F)
                    {
                        s.space.release(at, F);
                    }
                    assert.equal(s.space.figures().pinsNow, 0);
                }
                whole(s, `${name}@${stop}`);
                if (sourcing)
                {
                    // Nothing of theirs was written: a fill cut short is unfilled again.
                    assert.equal(s.space.figures().onDisk, 0, `${name}@${stop}: on the disk`);
                    // A range half given its source by the one that died is the host's
                    // to unmap and give again.
                    if (s.space.source(5 * F, 2 * F, source) !== 'ok')
                    {
                        assert.equal(name, 'source', `${name}@${stop}: the source kept`);
                        assert.equal(s.space.unmap(5 * F, 2 * F), true);
                        assert.equal(s.space.source(5 * F, 2 * F, source), 'ok');
                    }
                    for (const at of [0, 0x7fff, F - 1])
                    {
                        assert.equal(s.read(5 * F + at), fileByte(5, at), `${name}@${stop}: 5`);
                        assert.equal(s.read(6 * F + at), fileByte(6, at), `${name}@${stop}: 6`);
                    }
                    whole(s, `${name}@${stop}, the source's frames read`);
                }
                if (!['unmap', 'unmapAll', 'discard', 'discardOnDisk'].includes(name))
                {
                    assert.equal(s.read(F + 5), 9, `${name}@${stop}: frame 1's bytes kept`);
                }
                assert.equal(s.space.map(6 * F, F), 'ok');
                s.space.evictNow(0, F);
                assert.equal(s.space.unmap(0, frames * F), true, `${name}@${stop}: all unmapped`);
                whole(s, `${name}@${stop}, then all given back`);
                // A chunk's state page is kept until the space ends: one per chunk used.
                const statePages = s.space.figures().statePages;
                assert.ok(statePages >= 1 && statePages <= Math.ceil(frames / 4096),
                    `${name}@${stop}: ${statePages} state pages`);
                assert.equal(s.taken(), 0, `${name}@${stop}: every page given back`);
            }
            catch (e){
                broken.push(`${stop}: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`);
            }
        }
        // `stop` is now how many changes the operation makes whole.
        assert.ok(stop > 0, `${name} made no change to stop after`);
        assert.deepEqual(broken, [], `${name}: ${stop} changes`);
    });
}
