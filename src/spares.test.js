/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from './test.fixture.js';
import { createSpares } from './spares.js';

test('spares: the last given back is taken first, and none when there is none', ()=>{
    const spares = /** @type {typeof createSpares<string>} */ (createSpares)();
    assert.equal(spares.pop(), undefined);
    spares.push('a');
    spares.push('b');
    assert.equal(spares.pop(), 'b');
    spares.push('c');
    assert.deepEqual([spares.pop(), spares.pop(), spares.pop()], ['c', 'a', undefined]);
});

test('a wait on the event loop makes no list anew in code not compiled well yet, as a program\'s'
    + ' first minutes run: a ring\'s, and a link\'s', ()=>{
    // An engine that compiles well leaves the lists out: only a process that does not shows them.
    const measure = `
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createLinkMemory, openLink } from './link.js';
import { createMemory } from './memory.js';
import { createRingMemory, openRing } from './ring.js';
const run = await createMemory({ memory: { hot: 8 << 20 }, threads: 4 });
const memory = createRingMemory({ capacity: 4096 });
const reader = openRing(memory, { side: 'reader', identity: run.identity });
const writer = openRing(memory, { side: 'writer', identity: run.identities.join() });
const { a, b } = createLinkMemory({ words: 4 });
const link = openLink(a, {});
openLink(b, {});
for (const wait of [()=>{
    const waited = reader.waitBellAsync(reader.bell.seen());
    writer.bell.ring();
    return waited;
}, ()=>{
    const waited = link.idleAsync(Infinity);
    link.bell.ring();
    return waited;
}])
{
    await bytesPerCall(wait, { calls: 500 });
    console.log(allocatedWhere(Infinity));
}
process.exit(0);`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--no-turbofan', '--no-maglev',
        '--input-type=module', '-e', measure], { encoding: 'utf8',
        cwd: new URL('.', import.meta.url) });
    const said = stdout.trim().split('\n');
    assert.equal(said.length, 2, stderr);
    for (const sites of said)
    {
        const made = [...sites.matchAll(/(?:push|pop) \S+ ([\d.]+) B/g)]
            .reduce((sum, [, bytes])=>sum + Number(bytes), 0);
        assert.ok(made < 8, `${made.toFixed(1)} bytes of lists a wait: ${sites.slice(0, 400)}`);
    }
});

test('a wait makes nothing of Cellar\'s own in code not compiled well yet: on the event loop, and'
    + ' blocking with servers whose doorbell and channel say where it sleeps', ()=>{
    const measure = `
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createDoorbell, openDoorbell, serveWhileWaiting } from './bell.js';
import { channelBytes, createChannel, openServer } from './channel.js';
import { createMemory } from './memory.js';
import { createRingMemory, openRing } from './ring.js';
const run = await createMemory({ memory: { hot: 8 << 20 }, threads: 4 });
const place = ()=>createDoorbell({ memory: run.memory, at: run.place(64) });
const memory = createRingMemory({ capacity: 4096 });
const reader = openRing(memory, { side: 'reader', identity: run.identity });
const writer = openRing(memory, { side: 'writer', identity: run.identities.join() });
const doorbell = place();
const bell = openDoorbell(place());
const shape = { slots: 4, slotBytes: 64 };
openServer(createChannel({ ...shape, memory: run.memory, at: run.place(channelBytes(shape)) }));
serveWhileWaiting(()=>{}, { bell: doorbell });
serveWhileWaiting(()=>{});
let ended = ()=>{};
const taken = resolve=>{
    ended = resolve;
};
const over = ()=>ended();
for (const wait of [()=>{
    const waited = new Promise(taken);
    reader.waitBellThen(reader.bell.seen(), undefined, over, over);
    writer.bell.ring();
    return waited;
}, ()=>{
    bell.wait(bell.seen(), 0.05, 0);
}])
{
    await bytesPerCall(wait, { calls: 500 });
    console.log(allocatedWhere(Infinity));
}
process.exit(0);`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--no-turbofan', '--no-maglev',
        '--input-type=module', '-e', measure], { encoding: 'utf8',
        cwd: new URL('.', import.meta.url) });
    const said = stdout.trim().split('\n');
    assert.equal(said.length, 2, stderr);
    for (const sites of said)
    {
        // Not the engine's: its sleep (`lookAsync`), its promises, the clock's numbers.
        const own = /(?:next|values|push|pop|say\w+|sleepOver|\S*hook) \S+ ([\d.]+) B/g;
        const made = [...sites.matchAll(own)]
            .reduce((sum, [, bytes])=>sum + Number(bytes), 0);
        assert.ok(made < 8, `${made.toFixed(1)} bytes a wait: ${sites.slice(0, 500)}`);
    }
});
