/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a call of each main path makes on the heap, beside those its own
 * suite measures (the cache's with and put, the channel, the lending, the
 * frames' touch and fault, the arena, a byte ring): a ring's records, a
 * journal of each kind, a link's calls and its methods' asks, the pages and the account. Each
 * either makes nothing - under `NOISE_BYTES` a call - or a
 * stated constant: what it hands its caller.
 */

import assert from 'node:assert/strict';
import { replacing, test } from './test.fixture.js';
import { cacheOf } from './cache.fixture.js';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createBuddy } from './buddy.js';
import { READ_WORD, WRITTEN_WORD, createRingMemory, openRing, ringBytes, ringMemoryAt }
    from './ring.js';
import { createJournalMemory, openJournal } from './journal.js';
import { createLinkMemory, openLink } from './link.js';
import { openPages } from './pages.js';
import { createAccountMemory, openAccount } from './account.js';
import { tableOf } from './identity.fixture.js';
import { createDoorbell, mayWait, openDoorbell, pause } from './bell.js';
import { createMemory } from './memory.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { openQuiet, quietBytes } from './quiet.js';
import { readUnits } from './text.js';
import { createStamps } from './stamps.js';
import { createTableMemory, openTable } from './table.js';

const empty = ()=>undefined;
/** @param {() => unknown} body */
const measured = body=>bytesPerCall(body, { calls: 4000, empty });
/** What one view of shared memory costs on this engine: made here, a call at a time. */
const oneView = async()=>{
    const shared = new SharedArrayBuffer(4096);
    let n = 0;
    return measured(()=>{
        n += new Uint8Array(shared, (n & 15) * 256, 256).length;
        return undefined;
    });
};

test('a ring\'s record makes only the view a peek hands out, and none read where it lies',
    async()=>{
        const ring = openRing(createRingMemory({ capacity: 4096 }));
        const record = new Uint8Array(32);
        const written = await measured(()=>{
            ring.write(record);
            ring.peek();
            ring.release();
            return undefined;
        });
        const reserved = await measured(()=>{
            const at = ring.reserve(32);
            ring.bytes[at] = 1;
            ring.commit();
            ring.peek();
            ring.release();
            return undefined;
        });
        /** @param {Uint8Array} bytes @param {number} at @param {number} length */
        const take = (bytes, at, length)=>bytes[at] + length;
        const drained = await measured(()=>{
            ring.write(record);
            ring.drainAt(take);
            return undefined;
        });
        assert.ok(drained < NOISE_BYTES, `${drained.toFixed(1)} bytes a write and drainAt:`
            + ` ${allocatedWhere()}`);
        const view = await oneView();
        assert.ok(view > 0, 'a view not measured');
        for (const [what, bytes] of /** @type {const} */ ([['write', written],
            ['reserve and commit', reserved]]))
        {
            assert.ok(bytes < view + 16, `${bytes.toFixed(1)} bytes a ${what}, peek and release,`
            + ` a view ${view.toFixed(1)}: ${allocatedWhere()}`);
        }
    });

test('asking whether a thread may block, and a pause, make nothing: one word a thread', async()=>{
    const bytes = await measured(()=>{
        mayWait();
        pause(0);
        return undefined;
    });
    assert.ok(bytes < NOISE_BYTES, `${bytes.toFixed(1)} bytes a look and a pause:`
        + ` ${allocatedWhere()}`);
});

test('a journal\'s commit and read make nothing, of one writer and of many', async()=>{
    const one = openJournal(createJournalMemory({ records: 64, bytes: 64 }));
    const many = openJournal(createJournalMemory({ records: 64, writers: 4, slotBytes: 64 }),
        { identity: tableOf(8).join() });
    /** @param {DataView} record @param {number} length */
    const take = (record, length)=>length;
    for (const [what, journal] of /** @type {const} */ ([['one', one], ['many', many]]))
    {
        const bytes = await measured(()=>{
            journal.draft(16).setInt32(0, 7, true);
            journal.read(journal.commit(), take);
            return undefined;
        });
        assert.ok(bytes < NOISE_BYTES, `${bytes.toFixed(1)} bytes a commit and read, ${what}`
            + ` writer: ${allocatedWhere()}`);
    }
});

test('a record that came in parts, gathered in the run\'s memory, makes nothing, and its counts'
    + ' stay small integers however far the ring goes', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 2 });
    const capacity = 16 << 10;
    const memory = { memory: run.memory, at: run.place(ringBytes({ capacity })) };
    createRingMemory({ capacity, ...memory });
    const piece = new Uint8Array(run.memory.buffer, run.place(1 << 10), 1 << 10).fill(7);
    for (const [start, where] of /** @type {const} */ ([[0, 'from 0'],
        [2 ** 28, 'past 1 GiB'], [2 ** 30 - 9000, 'round its counts\' end']]))
    {
        const lies = ringMemoryAt(run.memory, memory.at);
        const words = new Int32Array(run.memory.buffer, memory.at);
        Atomics.store(words, WRITTEN_WORD, start);
        Atomics.store(words, READ_WORD, start);
        const reader = openRing(lies);
        const writer = openRing(lies);
        const place = run.place(4 << 20);
        reader.gatherInto({ memory: run.memory, at: place, bytes: 64 << 10 });
        let sum = 0;
        /** @param {Uint8Array} bytes @param {number} at @param {number} length */
        const take = (bytes, at, length)=>{
            sum += bytes[at + length - 1] + length;
        };
        const bytes = await measured(()=>{
            for (let k = 0; k < 12; k++)
            {
                writer.record.write(piece);
                reader.drainAt(take);
            }
            writer.record.end();
            reader.drainAt(take);
            return undefined;
        });
        // What `Atomics.load` answers past 2^30 is a number on the heap in Chrome.
        assert.ok(words[WRITTEN_WORD] >= 0 && words[WRITTEN_WORD] < 2 ** 30);
        assert.equal(words[READ_WORD], words[WRITTEN_WORD]);
        const { gathered, gatheredBytes } = reader.figures();
        assert.ok(gathered > 1000 && gatheredBytes === gathered * 12 * piece.length);
        assert.equal(sum, gathered * (12 * piece.length + 7));
        assert.ok(bytes < NOISE_BYTES, `${where}: ${bytes.toFixed(1)} bytes a record of 12 parts: ${
            allocatedWhere(8)}`);
    }
    run.close();
});

test('a run of bytes written into a record makes no view of itself', async()=>{
    const ring = openRing(createRingMemory({ capacity: 4096 }));
    const run = new Uint8Array(300).fill(7);
    /** @param {Uint8Array} bytes @param {number} at @param {number} length */
    const take = (bytes, at, length)=>bytes[at] + length;
    const made = await measured(()=>{
        // Held, a record of a said length lies whole.
        ring.record.expect(run.length);
        ring.record.hold();
        ring.record.write(run);
        ring.record.end();
        ring.drainAt(take);
        return undefined;
    });
    assert.ok(made < 8, `${made.toFixed(1)} bytes a run, a view a hundred: ${allocatedWhere()}`);
});

test('a link\'s word call makes nothing; a call in place makes its promise; a value call its'
    + ' records and values', async()=>{
    const words = createLinkMemory({ words: 2 });
    const executor = openLink(words.b, {});
    const process = openLink(words.a, {});
    const wordCall = await measured(()=>{
        process.request[0] = 3;
        process.sendWords();
        const run = /** @type {Int32Array} */ (executor.takeWords());
        executor.reply[0] = run[0] + 1;
        executor.answerWords();
        process.answered();
        return undefined;
    });
    assert.ok(wordCall < NOISE_BYTES, `${wordCall.toFixed(1)} bytes a word call:`
        + ` ${allocatedWhere()}`);

    const inPlace = createLinkMemory({ words: 2 });
    const asking = openLink(inPlace.a, {});
    const serving = openLink(inPlace.b, {}, { words: (request, answer)=>{
        answer[0] = request[0] + 1;
    } });
    const request = new Uint8Array(8);
    /** @param {Uint8Array} answer */
    const read = answer=>answer[0];
    const awaited = await measured(async()=>{
        await Promise.resolve();
    });
    const bytesCall = await measured(async()=>{
        const answered = asking.callBytes(request, read);
        serving.pump();
        asking.pump();
        await answered;
    });
    // The promise it hands back, its two settlers and its settling, over an async
    // body's own: 192.0 to 193.2 bytes in ten runs on Node 24 beside four CPU hogs,
    // the bound that and `NOISE_BYTES`. An executor or a context of its own made a
    // call (as it did) is 400.
    assert.ok(bytesCall - awaited < 195, `${bytesCall.toFixed(1)} bytes a call in place, an`
        + ` awaited body ${awaited.toFixed(1)}: ${allocatedWhere()}`);

    const values = createLinkMemory();
    const left = openLink(values.a, {});
    const right = openLink(values.b, { sum: { add: (/** @type {number} */ x,
        /** @type {number} */ y)=>x + y, sub: (/** @type {number} */ x,
        /** @type {number} */ y)=>x - y } });
    // The method a call names changes from call to call, as a program's do: no name
    // the engine could fold into a constant.
    const methods = ['add', 'sub'];
    let turn = 0;
    const valueCall = await measured(async()=>{
        const answered = left.call('sum', methods[turn++ & 1], [1, 2]);
        right.pump();
        left.pump();
        await answered;
    });
    // The promise with its two settlers, 216 bytes, and this test's own list of arguments, 16:
    // 232.0 on Node 24. The waiting call's record and its place by number, and the list the
    // other side reads the arguments into, are used again.
    assert.ok(valueCall - awaited < 234, `${valueCall.toFixed(1)} bytes a value call, an`
        + ` awaited body ${awaited.toFixed(1)}: ${allocatedWhere()}`);
});

test('a call with a time makes its promise alone, no timer of its own; bytes lent, the view their'
    + ' handler is given', async()=>{
    const { a, b } = createLinkMemory({ words: 4 });
    let got = 0;
    const serving = openLink(b, { t: { add: (/** @type {number} */ x)=>x, take: (
        /** @type {Uint8Array} */ bytes)=>{
        got += bytes[9];
    } } });
    const asking = openLink(a, {});
    const args = [1];
    const settled = Promise.resolve();
    const awaited = await measured(()=>settled);
    const timed = await measured(()=>{
        const answered = asking.call('t', 'add', args, 60_000);
        serving.pump();
        asking.pump();
        return answered;
    });
    // 216 and the clock's readings: a timer made a call was 1,748 in all.
    assert.ok(timed - awaited < 300, `${timed.toFixed(1)} bytes a call with a time:`
        + ` ${allocatedWhere()}`);
    const lent = [new Uint8Array(4096).fill(3)];
    const told = await measured(()=>{
        asking.tell('t', 'take', lent);
        serving.pump();
        return undefined;
    });
    assert.ok(told < 112, `${told.toFixed(1)} bytes a tell of 4 KiB lent: ${allocatedWhere()}`);
    assert.ok(got > 0);
    asking.close();
});

test('an ask, a call told and a pump of some of them make nothing of their own', async()=>{
    const { a, b } = createLinkMemory({ words: 4 });
    let got = 0;
    const serving = openLink(b, { sum: { add: (/** @type {number} */ x,
        /** @type {number} */ y)=>x + y, none: ()=>undefined, say: (/** @type {number} */ x)=>{
        got += x;
    } } }, { words: ()=>4 });
    const asking = openLink(a, {});
    const args = [1, 2];
    /** @type {any[]} */
    const none = [];
    const words = { words: true };
    const only = { only: { sum: ['say'] } };
    /** @type {[string, () => void][]} */
    const roads = [
        ['an ask of values', ()=>{
            got += asking.ask('sum', 'add', args);
        }],
        ['an ask of nothing', ()=>asking.ask('sum', 'none', none)],
        ['a call told', ()=>{
            asking.tell('sum', 'say', args);
            serving.pump();
        }],
        ['a pump of words alone', ()=>{
            serving.pump(words);
        }],
        ['a pump of named methods', ()=>{
            asking.tell('sum', 'say', args);
            serving.pump(only);
        }],
        ['an idle of no time', ()=>{
            serving.idle(0);
        }],
    ];
    for (const [what, road] of roads)
    {
        const made = await measured(()=>{
            road();
            return undefined;
        });
        assert.ok(made < NOISE_BYTES, `${made.toFixed(1)} bytes ${what}: ${allocatedWhere()}`);
    }
    assert.ok(got > 0);
});

test('a method\'s ask in place makes no list, record or value', async()=>{
    const { a, b } = createLinkMemory({ words: 4 });
    openLink(b, { sum: { add: (/** @type {number} */ x, /** @type {number} */ y)=>x + y } });
    const asking = openLink(a, {}, { methods: { sum: { add: { args: ['i32', 'f64'],
        answer: 'f64' } } } });
    const args = [1, 2];
    let sum = 0;
    const asked = await measured(()=>{
        sum += asking.ask('sum', 'add', args);
        return undefined;
    });
    // A list of the arguments made a call was 64 bytes.
    assert.ok(asked < NOISE_BYTES, `${asked.toFixed(1)} bytes an ask in place:`
        + ` ${allocatedWhere()}`);
    assert.ok(sum > 0);
});

test('a page taken and given back, and an account\'s take and give, make nothing', async()=>{
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 64, shared: true });
    const pages = openPages({ memory, at: 0, first: 1, count: 32, identity: tableOf(4).join() });
    const page = await measured(()=>{
        const taken = /** @type {{ page: number }} */ (pages.take());
        pages.placed(taken.page);
        pages.give(taken.page);
        return undefined;
    });
    const pageSites = allocatedWhere();
    // A take answers `{ page, given }`, its contract: an engine that does not
    // elide it (Node 24; Node 22 does) makes that one object, measured here beside it.
    /** @type {{ page: number, given: boolean }[]} */
    const kept = [{ page: 0, given: false }];
    let n = 0;
    const answer = await measured(()=>{
        kept[0] = { page: n++, given: (n & 1) === 0 };
        return undefined;
    });
    assert.ok(page < answer + NOISE_BYTES, `${page.toFixed(1)} bytes a page taken and given,`
        + ` its answer`
        + ` ${answer.toFixed(1)}: ${pageSites}`);
    const account = openAccount(createAccountMemory({ limit: 1 << 30,
        kinds: { guest: Infinity } }));
    const taken = await measured(()=>{
        account.take(1 << 16, 'guest');
        account.give(1 << 16, 'guest');
        return undefined;
    });
    assert.ok(taken < NOISE_BYTES, `${taken.toFixed(1)} bytes an account's take and give:`
        + ` ${allocatedWhere()}`);
});

test('a frame put out and read back makes its name in the page file and the view of its page, which'
    + ' the page file is given, and no closure; by numbers, neither', async()=>{
    const run = await createMemory({ memory: { hot: 16 << 20, limit: 48 << 20 }, threads: 4,
        small: 256 << 10 });
    const nullFrame = run.place(65536);
    const table = new Uint32Array(run.memory.buffer, run.place(4096), 1024);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const parts = { memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: 1024, pageCount: run.pages.count })) };
    const yes = { evict: ()=>true, restore: ()=>true, drop: ()=>true };
    const space = openFrames({ ...parts, pageFile: yes });
    space.map(0, 65536);
    // Frames mapped and unmapped: the pages in a list used again, the entries read signed.
    const mapped = await measured(()=>{
        space.map(8 * 65536, 8 * 65536);
        space.unmap(8 * 65536, 8 * 65536);
        space.settle();
        return undefined;
    });
    assert.ok(mapped < 8, `${mapped.toFixed(1)} bytes a map and unmap of 8: ${allocatedWhere()}`);
    let out = 0;
    /** @param {typeof space} from */
    const outAndBack = from=>measured(()=>{
        from.evictNow(0, 65536);
        out += from.settle() === 0 ? 1 : 0;
        from.fault(0);
        return undefined;
    });
    const byName = await outAndBack(space);
    assert.ok(out > 2000);
    // Named by the profile: the name and the view, no closure of `writeOut`'s.
    const own = /\bwriteOut frames\.js:\d+ ([\d.]+) B/.exec(allocatedWhere(Infinity))?.[1] ?? '0';
    assert.ok(Number(own) < 60, `${own} bytes in writeOut a frame: ${allocatedWhere(12)}`);
    // Nor its read back: no closure or list of a restore of many.
    assert.ok(!/\b(restoreRun|restore|finish) frames/.test(allocatedWhere(8)), allocatedWhere(12));
    const numbers = openFrames({ ...parts, pageFile: { ...yes, byFrame: yes } });
    const byNumbers = await outAndBack(numbers);
    assert.ok(byName - byNumbers > 200, `${byName} by name, ${byNumbers} by numbers`);
    assert.ok(!/subarray|frameName/.test(allocatedWhere(8)), allocatedWhere(12));
    run.close();
});

test('a wait on the event loop that sleeps makes what the engine makes for it, nothing of its own:'
    + ' endless, with an end, or one its owner may end', async()=>{
    const words = new Int32Array(new SharedArrayBuffer(8));
    const ended = ()=>'woke';
    // The engine's own: its sleep, the sleep's promise and the one it is answered with.
    const engine = await measured(()=>{
        const { value } = /** @type {any} */ (Atomics).waitAsync(words, 0, words[0]);
        const answer = value.then(ended);
        Atomics.add(words, 0, 1);
        Atomics.notify(words, 0);
        return answer;
    });
    const bell = openDoorbell(createDoorbell());
    const quit = { asleep: false, ended: false };
    /** @type {[string, () => Promise<unknown>, number][]} */
    const waits = [['endless', ()=>bell.waitAsync(bell.seen()), 24],
        ['its owner may end', ()=>bell.waitAsync(bell.seen(), undefined, quit), 24],
        // Its deadline and the time left are numbers made on the heap.
        ['with an end', ()=>bell.waitAsync(bell.seen(), 1000), 80]];
    for (const [what, wait, room] of waits)
    {
        const bytes = await measured(()=>{
            const answer = wait();
            bell.ring();
            return answer;
        });
        assert.ok(bytes - engine < room, `${bytes.toFixed(1)} bytes a wait (${what}), the engine's`
            + ` ${engine.toFixed(1)}: ${allocatedWhere(8)}`);
    }
});

test('a name read from its bytes makes its string and nothing else, of either width', async()=>{
    const bytes = new Uint8Array(new SharedArrayBuffer(256)).map((_, n)=>97 + n % 26);
    for (const wide of [false, true])
    {
        let units = 0;
        await measured(()=>{
            units += readUnits(bytes, 8, 24, wide).length;
            return undefined;
        });
        assert.ok(units >= 24 * 4000);
        const sites = allocatedWhere(8);
        const own = /\breadUnits text\.js:\d+ ([\d.]+) B/.exec(sites)?.[1] ?? '0';
        assert.ok(Number(own) < NOISE_BYTES && !/subarray/.test(sites), sites);
    }
});

test('a cell stored under the same high word makes no bigint, and a watch of a part of its range'
    + ' taken again makes its list and nothing for its intervals', async()=>{
    const table = openTable(createTableMemory({ rows: 2, columns: ['level'] }));
    let level = 0;
    const stored = await measured(()=>{
        level = level + 1 & 0xffff;
        table.set(1, 0, level);
        return undefined;
    });
    assert.ok(stored < 1, `${stored} bytes a store: ${allocatedWhere()}`);
    const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 2 });
    const stamps = createStamps(run);
    stamps.mark(0, 1 << 20);
    const watch = stamps.watch(0, 1 << 20);
    let part = 0;
    // Parts of other lengths, so that each take cuts intervals and joins them.
    const taken = await measured(()=>{
        part++;
        return watch.changed((part * 7 % 200) * 4096, (1 + part % 50) * 4096);
    });
    assert.ok(taken < 8, `${taken} bytes a take: ${allocatedWhere()}`);
    stamps.close();
    run.close();
});

test('a wait of a ring\'s reader that watches its writer, and one of a link\'s side, make the wait'
    + ' alone: no watch, race or frame of their own', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 }, threads: 4 });
    const memory = createRingMemory({ capacity: 4096 });
    const reader = openRing(memory, { side: 'reader', identity: run.identity });
    const writer = openRing(memory, { side: 'writer', identity: run.identities.join() });
    const rung = await measured(()=>{
        const wait = reader.waitBellAsync(reader.bell.seen());
        writer.bell.ring();
        return wait;
    });
    // What the engine makes for a sleep, more of it before its code is compiled well.
    assert.ok(rung < 900 && !/waitFreed|watchFreed|\brace\b|waitUnwatched/.test(allocatedWhere(8)),
        `${rung.toFixed(1)} bytes a ring's wait: ${allocatedWhere(8)}`);
    const { a, b } = createLinkMemory({ capacity: 4096 });
    const link = openLink(a, {});
    const other = openLink(b, {});
    // Ended by a host's answer, beside one that does not come: no clock in the measure.
    const never = new Promise(()=>{});
    const idle = await measured(()=>{
        /** @type {(value?: unknown) => void} */
        let answer = ()=>{};
        const wait = link.idleAsync(Infinity, undefined, [never, new Promise(resolve=>{
            answer = resolve;
        })]);
        answer();
        return wait;
    });
    assert.ok(idle < 1800 && !/\bsleepAsync\b|waitForWake|\bSet\b/.test(allocatedWhere(10)),
        `${idle.toFixed(1)} bytes a link's: ${allocatedWhere(10)}`);
    assert.equal(await link.idleAsync(1), 'timed-out');
    link.close();
    other.close();
    reader.close();
    run.close();
});

test('a loop that a kept function goes on with makes at each wait what the engine makes for it and'
    + ' no more: over a ring\'s bell, and a link\'s own serve', async()=>{
    const WAITS = 50;
    /**
     * The bytes a wait of a loop of `WAITS`: `wait` waits once, `go` going on, and answers
     * whether it does; `ring` wakes it.
     *
     * @param {(go: () => void) => boolean} wait @param {() => void} ring
     * @param {number} [calls]
     */
    const perWait = async(wait, ring, calls = 100)=>{
        let left = 0;
        /** @type {(value?: unknown) => void} */
        let done = ()=>{};
        const go = ()=>{
            while (left-- > 0)
            {
                const slept = wait(go);
                ring();
                if (slept)
                {
                    return;
                }
            }
            done();
        };
        return await bytesPerCall(()=>new Promise(resolve=>{
            left = WAITS;
            done = resolve;
            go();
        }), { calls }) / WAITS;
    };
    const words = new Int32Array(new SharedArrayBuffer(8));
    const engine = await perWait(go=>{
        void /** @type {any} */ (Atomics).waitAsync(words, 0, words[0]).value.then(go);
        return true;
    }, ()=>{
        Atomics.add(words, 0, 1);
        Atomics.notify(words, 0);
    });
    const run = await createMemory({ memory: { hot: 8 << 20 }, threads: 4 });
    const memory = createRingMemory({ capacity: 4096 });
    const reader = openRing(memory, { side: 'reader', identity: run.identity });
    const writer = openRing(memory, { side: 'writer', identity: run.identities.join() });
    /** @param {unknown} error */
    const failed = error=>assert.fail(String(error));
    const own = await perWait(go=>
        reader.waitBellThen(reader.bell.seen(), undefined, go, failed) === null,
    ()=>writer.bell.ring());
    assert.ok(own - engine < 20, `${own.toFixed(1)} bytes a wait of a ring's loop, the engine's`
        + ` ${engine.toFixed(1)}: ${allocatedWhere(8)}`);
    const ends = createLinkMemory({ words: 4 });
    const side = openLink(ends.a, {});
    const idle = await perWait(go=>side.idleThen(undefined, go, failed) === null,
        ()=>side.bell.ring());
    assert.ok(idle - engine < 20, `${idle.toFixed(1)} bytes a wait of a link's side: ${
        allocatedWhere(8)}`);
    // Ready ends it with no wait, and a close the wait that sleeps.
    assert.equal(side.idleThen(()=>true, ()=>assert.fail('called'), failed), 'handled');
    const closed = new Promise(resolve=>{
        assert.equal(side.idleThen(undefined, resolve, failed), null);
    });
    side.close();
    assert.equal(await closed, 'closed');
    assert.equal(side.idleThen(undefined, ()=>assert.fail('called'), failed), 'closed');
    // It ends at once where the bell moved already, `then` not called.
    const seen = reader.bell.seen();
    writer.bell.ring();
    assert.equal(reader.waitBellThen(seen, undefined, ()=>assert.fail('called'),
        failed), 'moved');
    const { a, b } = createLinkMemory({ words: 4 });
    const serving = openLink(b, {}, { words: ()=>4 });
    const asking = openLink(a, {});
    const served = serving.serve();
    let calls = 0;
    await perWait(go=>{
        asking.sendWords();
        const look = ()=>(asking.answered() ? go() : setImmediate(look));
        setImmediate(look);
        calls++;
        return true;
    }, ()=>{}, 10);
    const sites = allocatedWhere(Infinity);
    serving.close();
    asking.close();
    await served;
    // The clock's numbers alone: an async loop's own at each wait were 200.
    const loops = [...sites.matchAll(/(?:serveLoop|goOn) \S+ ([\d.]+) B/g)]
        .reduce((sum, [, bytes])=>sum + Number(bytes), 0) / WAITS;
    assert.ok(calls > 1000 && loops < 100, `${loops.toFixed(1)} bytes of the serve's own a wait: ${
        sites.slice(0, 600)}`);
    reader.close();
    run.close();
});

test('what the bodies take in memory, and what of it they do not fill, asked as numbers: as the'
    + ' report has them, over shared segments, their own and held memory, nothing made', async()=>{
    // A memory of one thread's too, whose growth detaches the views of its segments' lists.
    for (const shared of [true, false])
    {
        const opened = ()=>cacheOf({ budget: 16 << 20, segmentBytes: 1 << 20 });
        const { keeper, reader } = await (shared ? opened()
            : replacing(globalThis, 'SharedArrayBuffer', undefined, opened));
        const same = ()=>{
            // The numbers first: the report opens again the lists a grow detached.
            const numbers = [keeper.placedBytes(), keeper.roundingBytes()];
            const { placedBytes, roundingBytes } = keeper.figures();
            assert.deepEqual(numbers, [placedBytes, roundingBytes]);
            return placedBytes;
        };
        assert.equal(same(), 0);
        for (let n = 0; n < 200; n++)
        {
            assert.equal(reader.put(`body/${n}`, new Uint8Array(100 + 37 * n)), true);
        }
        // Past a segment: one of its own.
        assert.equal(reader.put('large', new Uint8Array((3 << 20) + 5)), true);
        assert.ok(reader.hold('held', 5000));
        const all = same();
        assert.ok(all > 3 << 20 && keeper.roundingBytes() > 0);
        for (let n = 0; n < 200; n += 2)
        {
            keeper.drop(`body/${n}`);
        }
        keeper.drop('large');
        assert.ok(same() < all);
        let sum = 0;
        const made = await measured(()=>{
            sum = keeper.placedBytes() + keeper.roundingBytes();
            return undefined;
        });
        assert.ok(sum > 0 && made < 1, `${made} bytes: ${allocatedWhere()}`);
        keeper.close();
    }
});

test('a walk over a segment\'s room lists makes nothing at a step', async()=>{
    const buddy = createBuddy(1 << 20);
    for (let owner = 0; owner < 200; owner++)
    {
        buddy.own(buddy.place(4096), owner);
    }
    /** @type {number[]} */
    const owners = [];
    const made = await measured(()=>void buddy.ownersInto(0, 1 << 20, owners));
    assert.equal(owners.length, 200);
    assert.ok(made < 100, `${made.toFixed(1)} bytes a walk of 200 steps: ${allocatedWhere()}`);
});
