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
 * offer, an offer taken for room, a reclaim, and a `gone` itself - the opening is
 * stopped after its
 * N-th change of the space's memory, for every N up to all it makes: every
 * Atomics store, add, sub, and, or, xor, exchange and compareExchange on that
 * memory counts, and from the stop on none goes through, nor a notify or a wait.
 * No `finally` lets go of anything, as for a worker terminated. Then another
 * opening says it gone, and the space must be whole and go on.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { FRAME_BYTES } from './frame-table.js';
import { STOPPED, keeperFile, openSpace, spaceOf, whole } from './frames.fixture.js';

const F = FRAME_BYTES;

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

/** @typedef {Awaited<ReturnType<typeof spaceOf>>} Space */
/** @typedef {ReturnType<typeof openSpace>} Opening */

/**
 * The operations, each with what is made before it (outside the stop) and what it
 * does: `s` the living opening, `dead` the one stopped.
 *
 * @type {Record<string, { before?: (s: Space, dead: Opening) => (() => void) | void,
 *     work: (s: Space, dead: Opening) => void }>}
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
    // The one recovering dies too: an opening stopped half way through a map, and the
    // one saying it gone stopped in turn; the living one says both gone.
    gone: { before: s=>{
        const first = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
        stoppedAfter(buffersOf(s, first), 9, ()=>first.space.map(4 * F, 2 * F));
        firstGone = first.space.id;
        return ()=>{
            s.space.gone(first.space.id);
        };
    }, work: (s, dead)=>{
        dead.space.gone(firstGone);
    } },
};

for (const [name, { before, work }] of Object.entries(WORKS))
{
    test(`an opening stopped after every change it makes in ${name}: gone leaves the space`
        + ' whole', async()=>{
        /** @type {string[]} */
        const broken = [];
        let stop = 0;
        for (;; stop++)
        {
            const s = await spaceOf(8, 6);
            assert.equal(s.space.map(0, 3 * F), 'ok');
            s.write(F + 5, 9);
            const dead = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
            const after = before?.(s, dead);
            if (!stoppedAfter(buffersOf(s, dead), stop, ()=>work(s, dead)))
            {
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
                    assert.equal(s.space.figures().pinsAtGone, 1);
                    s.space.release(F, F);
                }
                whole(s, `${name}@${stop}`);
                if (!['unmap', 'unmapAll', 'discard', 'discardOnDisk'].includes(name))
                {
                    assert.equal(s.read(F + 5), 9, `${name}@${stop}: frame 1's bytes kept`);
                }
                assert.equal(s.space.map(6 * F, F), 'ok');
                s.space.evictNow(0, F);
                assert.equal(s.space.unmap(0, 8 * F), true, `${name}@${stop}: all unmapped`);
                whole(s, `${name}@${stop}, then all given back`);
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
