/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A full bottle with no disk, bodies that may go nowhere, every other one dropped: no page is
 * free whole, and half of each is. The bodies left are moved together, and the program has the
 * pages they leave.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createAccountMemory, openAccount } from './account.js';
import { blockOf } from './buddy.js';
import { closeTable } from './frames-space.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { reserveFlags } from './shared.js';

const MIB = 1 << 20;
const F = 65536;
const STAYS = reserveFlags({ onlyCopy: true, disk: 'never' });

/**
 * Full of bodies of the lengths `lengthOf` says, 40 MiB of them.
 *
 * @param {(n: number) => number} lengthOf @param {number} [flags]
 */
const full = async(lengthOf, flags = STAYS)=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, coldAfterMs: 1e6 });
    const reader = run.reader({ ...keeper.calls });
    run.place(F);
    const count = 2048;
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
        pageFile: null, at: run.place(framesBytes({ count, pageCount: run.pages.count })) });
    const free = run.pages.free() * F;
    let bodies = 0;
    const body = (/** @type {number} */ n)=>new Uint8Array(lengthOf(n)).fill(n);
    for (let bytes = 0; bytes < 40 * MIB && bodies < 60_000; bodies++)
    {
        assert.equal(reader.put(`body/${bodies}`, body(bodies), flags), true);
        bytes += lengthOf(bodies);
    }
    let at = 0;
    return { run, keeper, reader, space, free, bodies,
        /** `frames` at a time till refused: the bytes had. @param {number} frames */
        fill(frames){
            const from = at;
            for (;;)
            {
                const ask = ()=>space.map(at * F, frames * F);
                let answer = ask();
                if (answer === 'later')
                {
                    try
                    {
                        answer = run.pages.withRoom(frames, ()=>{
                            const now = ask();
                            return now === 'later' ? null : now;
                        }, ()=>'no page');
                    }
                    catch {
                        answer = 'failed';
                    }
                }
                if (answer !== 'ok')
                {
                    return (at - from) * F;
                }
                at += frames;
            }
        },
        /** Every byte of body `n` as it was put. @param {number} n */
        whole(n){
            assert.equal(reader.with(`body/${n}`, bytes=>bytes.length === lengthOf(n)
                && bytes.every(byte=>byte === (n & 0xff))), true, `body ${n}`);
        } };
};

const LENGTHS = {
    'of a quarter page': ()=>16000,
    'small': ()=>3000,
    'of many lengths': (/** @type {number} */ n)=>1 + (Math.imul(n, 48271) >>> 3) % 30_000,
};

for (const [what, lengthOf] of Object.entries(LENGTHS))
{
    for (const frames of [1, 16])
    {
        test(`every other body ${what} dropped, a program that commits ${frames} frames at a time`
            + ' has the room they leave, and each body left is whole', async()=>{
            const b = await full(lengthOf);
            let left = 0;
            for (let n = 0; n < b.bodies; n++)
            {
                n % 2 === 1 ? b.reader.drop(`body/${n}`) : left += blockOf(lengthOf(n));
            }
            const had = b.fill(frames);
            for (let n = 0; n < b.bodies; n += 2)
            {
                b.whole(n);
            }
            // A body takes a block of its own: what is over in one is no other's room.
            assert.ok(had >= (b.free - left) * 7 / 8, `${(had / MIB).toFixed(1)} MiB had of ${
                ((b.free - left) / MIB).toFixed(1)}, ${b.run.pages.demand()} wanted,`
                + ` ${b.run.pages.spare()} spare`);
            b.run.close();
        });
    }
}

test('a body read as the others are moved together stays where it is read, and so does the one'
    + ' beside it: its page would not come free', async()=>{
    const b = await full(()=>16000);
    for (let n = 1; n < b.bodies; n += 2)
    {
        b.reader.drop(`body/${n}`);
    }
    const where = (/** @type {number} */ n)=>b.reader.with(`body/${n}`, bytes=>bytes.byteOffset)
        ?? -1;
    // Of the last pages full once: the first that are emptied.
    const read = b.bodies - b.bodies % 2 - 12;
    const beside = [read - 2, read + 2].find(n=>Math.floor(where(n) / F)
        === Math.floor(where(read) / F)) ?? -1;
    const was = where(beside);
    b.reader.with(`body/${read}`, bytes=>{
        assert.ok(b.fill(1) > 12 * MIB);
        assert.ok(b.keeper.figures().moved > 0);
        // The program's pages are zeroed: one given under the read would show.
        assert.ok(bytes.every(byte=>byte === (read & 0xff)));
        assert.equal(where(beside), was);
    });
    assert.equal(where(read) >= 0, true);
    b.whole(read);
    b.run.close();
});

/** Every page of the run's another's, and `pages` wanted, answered once. */
const askOnce = (/** @type {Awaited<ReturnType<typeof full>>} */ b, /** @type {number} */ pages)=>{
    while (b.run.pages.take() !== null);
    b.run.pages.want(pages);
    b.run.pages.waitRoom(b.run.pages.roomSeen(), 0);
};

test('no more is moved than makes the pages wanted', async()=>{
    const b = await full(()=>16000);
    for (let n = 1; n < b.bodies; n += 2)
    {
        b.reader.drop(`body/${n}`);
    }
    askOnce(b, 1);
    assert.equal(b.run.pages.free(), 1);
    assert.ok(b.keeper.figures().moved <= 2, 'the bodies of one page');
    b.run.close();
});

test('a step of small bodies is bounded by how many they are, and what is left is said spare:'
    + ' whoever wants asks for it', async()=>{
    const b = await full(()=>200);
    for (let n = 1; n < b.bodies; n += 2)
    {
        b.reader.drop(`body/${n}`);
    }
    askOnce(b, 1000);
    const { moved } = b.keeper.figures();
    assert.ok(moved > 500 && moved <= 1024 + 256, `${moved} moved`);
    assert.ok(b.run.pages.free() > 0);
    assert.ok(b.run.pages.spare() > 0, 'more to have');
    b.run.close();
});

test('bodies that could go are not let go of while moving them makes the room', async()=>{
    const b = await full(()=>16000, 0);
    for (let n = 1; n < b.bodies; n += 2)
    {
        b.reader.drop(`body/${n}`);
    }
    askOnce(b, 1000);
    assert.ok(b.run.pages.free() > 0);
    for (let n = 0; n < b.bodies; n += 2)
    {
        b.whole(n);
    }
    b.run.close();
});

test('a page not all of whose bodies have a hole to go to keeps them all, and the holes looked at'
    + ' for it are free again', async()=>{
    // By the page: 16,000, as much dropped and 32,000. The large has no hole in any.
    const b = await full(n=>(n % 3 === 2 ? 32_000 : 16_000));
    const whole = b.bodies - b.bodies % 3;
    for (let n = 1; n < whole; n += 3)
    {
        b.reader.drop(`body/${n}`);
    }
    // The last page's, begun and not filled.
    for (let n = whole; n < b.bodies; n++)
    {
        b.reader.drop(`body/${n}`);
    }
    const holes = b.keeper.holeBytes();
    askOnce(b, 1000);
    assert.equal(b.keeper.figures().moved, 0);
    assert.equal(b.keeper.holeBytes(), holes);
    b.run.close();
});

test('bodies are moved in small steps: one answer moves a megabyte and a page at most', async()=>{
    const b = await full(()=>16000);
    for (let n = 1; n < b.bodies; n += 2)
    {
        b.reader.drop(`body/${n}`);
    }
    let most = 0;
    let was = b.keeper.figures().movedBytes;
    const { answered } = b.run.pages;
    b.run.pages.answered = want=>{
        const now = b.keeper.figures().movedBytes;
        most = Math.max(most, now - was);
        was = now;
        answered(want);
    };
    assert.ok(b.fill(64) > 12 * MIB);
    assert.ok(most > 0 && most <= MIB + F, `${most} bytes in one answer`);
    b.run.close();
});

test('the account at its limit, beside a cache of pages half full: a take has the room bodies'
    + ' moved together leave, all it asks at once, and no body goes for it', async()=>{
    const PART = 256 * 1024;
    const account = createAccountMemory({ limit: 32 * MIB,
        kinds: { cache: Infinity, guest: Infinity, control: Infinity } });
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, account });
    const reader = run.reader({ ...keeper.calls });
    const guest = openAccount(account, { room: bytes=>keeper.makeRoom(bytes) });
    const count = 1024;
    for (let n = 0; n < count; n++)
    {
        // Half may be made again: none of them is let go of either.
        const flags = n % 4 === 0 ? 0 : STAYS;
        assert.equal(reader.put(`body/${n}`, new Uint8Array(16_000).fill(n), flags), true);
    }
    for (let n = 1; n < count; n += 2)
    {
        reader.drop(`body/${n}`);
    }
    const { limit, used } = guest.figures();
    assert.equal(guest.take(/** @type {number} */ (limit) - used, 'guest'), true);
    // Not where every hole would be too little: nothing is moved in vain.
    assert.equal(guest.take(17 * MIB, 'guest'), false);
    assert.equal(keeper.figures().moved, 0);
    // Ten parts at once, more than a step moves; then one at a time.
    assert.equal(guest.take(10 * PART, 'guest'), true);
    for (let had = 10 * PART; had < 7 * MIB; had += PART)
    {
        assert.equal(guest.take(PART, 'guest'), true, `${had / MIB} MiB had of 8`);
    }
    assert.equal(keeper.figures().roomRefused, 1);
    for (let n = 0; n < count; n += 2)
    {
        assert.equal(reader.with(`body/${n}`, bytes=>bytes.every(byte=>byte === (n & 0xff))), true,
            `body ${n}`);
    }
    run.close();
});

test('a take refused leaves what the cache held then: what was free to go, and why the rest'
    + ' stayed', async()=>{
    const account = createAccountMemory({ limit: 32 * MIB,
        kinds: { cache: Infinity, guest: Infinity, control: Infinity } });
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, account });
    const reader = run.reader({ ...keeper.calls });
    const guest = openAccount(account, { room: bytes=>keeper.makeRoom(bytes) });
    assert.equal(keeper.figures().roomRefusal, null, 'none refused yet');
    assert.ok(reader.hold('held', 1 * MIB));
    for (const [name, flags] of /** @type {[string, number][]} */ ([['only', STAYS], ['read', 0],
        ['goes', 0]]))
    {
        assert.equal(reader.put(name, new Uint8Array(2 * F), flags), true);
    }
    reader.with('read', ()=>{
        assert.equal(guest.take(64 * MIB, 'guest'), false, 'past the limit: nobody asked');
        assert.equal(keeper.figures().roomRefusal, null);
        const { limit, used } = guest.figures();
        assert.equal(guest.take(/** @type {number} */ (limit) - used + 4 * F, 'guest'), false);
    });
    const said = keeper.figures().roomRefusal;
    assert.ok(said !== null);
    const { asked, held, holes, spare, ...stays } = said;
    assert.ok(asked >= 4 * F && holes === 0, JSON.stringify(said));
    assert.equal(spare, 2 * F);
    assert.deepEqual(stays, { memoryHeld: 1 * MIB, inUse: 2 * F, onlyHere: 2 * F });
    assert.equal(held, 1 * MIB + 6 * F);
    run.close();
});

for (const [what, drops] of /** @type {[string, (n: number, of: number) => boolean][]} */ ([
    ['every other body', n=>n % 2 === 1], ['the last half', (n, of)=>n >= of / 2]]))
{
    for (const frames of [1, 16])
    {
        test(`a place refused in a run full to its last page, then ${what} dropped: a program that`
            + ` commits ${frames} frames at a time asks again, and has the room`, async()=>{
            const b = await full(()=>16000);
            // To the last page: what the first map meets is no page free, not the limit.
            let { bodies } = b;
            while (b.reader.put(`body/${bodies}`, new Uint8Array(16000).fill(bodies), STAYS))
            {
                bodies++;
            }
            for (let one = b.run.pages.take(); one !== null; one = b.run.pages.take())
            {
                b.run.pages.placed(one.page);
            }
            assert.throws(()=>b.run.place(MIB), { name: 'RoomRefused' });
            let left = 0;
            for (let n = 0; n < bodies; n++)
            {
                drops(n, bodies) ? b.reader.drop(`body/${n}`) : left += blockOf(16000);
            }
            const had = b.fill(frames);
            assert.ok(had >= (b.free - left) * 7 / 8, `${(had / MIB).toFixed(1)} MiB had of ${
                ((b.free - left) / MIB).toFixed(1)}, ${b.run.pages.spare()} spare`);
            for (let n = 0; n < bodies; n++)
            {
                drops(n, bodies) || b.whole(n);
            }
            b.run.close();
        });
    }
}

test('a place refused, then what stood in its way dropped: the next has its run', async()=>{
    const b = await full(()=>16000);
    let { bodies } = b;
    while (b.reader.put(`body/${bodies}`, new Uint8Array(16000), STAYS))
    {
        bodies++;
    }
    assert.throws(()=>b.run.place(MIB), { name: 'RoomRefused' });
    for (let n = Math.floor(bodies / 2); n < bodies; n++)
    {
        b.reader.drop(`body/${n}`);
    }
    assert.ok(b.run.place(MIB) > 0);
    // Refused at once where the keeper, asked, has too little: no wait made for it.
    const began = performance.now();
    assert.throws(()=>b.run.place(48 * MIB), { name: 'RoomRefused' });
    assert.ok(performance.now() - began < 500);
    b.run.close();
});
