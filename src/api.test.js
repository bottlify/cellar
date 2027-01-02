/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as root from './index.js';
import * as advanced from './advanced.js';
import { cacheOf } from './cache.fixture.js';
import { identity } from './identity.fixture.js';

/**
 * The API written down: a name added, taken away or moved between the root
 * and the advanced entry is a change to the contract, made here on purpose
 * and in docs/api.md with it, never by the way.
 */
const ROOT = [
    'ACCOUNT_UNIT', 'ChannelClosed', 'ChannelFailed', 'ChannelNotAnswered', 'ChannelNotSent',
    'FRAME_BYTES', 'FRAME_CHECK', 'FRAME_CLOSED', 'FRAME_ENTRY_BITS', 'FRAME_OUT', 'FRAME_SEAM',
    'FRAME_TRIMMED', 'FRAMES_MOST', 'MOST_PINS', 'TOLD_BYTES', 'DETACHED_MOST',
    'deltaOf', 'entryBytesFor',
    'frameAt', 'frameBits', 'frameDelta', 'frameName', 'framesBytes', 'isUnmapped', 'mapFrame',
    'markFrameClosed',
    'markSeams', 'openFrames', 'openQuiet', 'placeOf', 'quietBytes', 'readPlace',
    'LinkAnswersNotSent', 'LinkClosed', 'LinkFailureCut', 'LinkNotAnswered', 'LinkNotSent',
    'LinkRecordRefused', 'PAGE_BYTES',
    'RUN_HOLDER',
    'GatherRefused', 'RingClosed', 'SPIN_MS', 'accountBytes', 'answerKeeper', 'createAccountMemory',
    'createArena', 'createChannel',
    'createDoorbell', 'CannotWait',
    'createJournalMemory', 'createDictionaryMemory', 'dictionaryBytes', 'openDictionary',
    'createSpansMemory', 'openSpans', 'spansBytes',
    'createLinkMemory', 'createReader', 'createRingMemory',
    'createTableMemory', 'deadlineOf', 'grainsOf', 'keeperWords', 'linkCarrier', 'loopLateness',
    'mayWait',
    'openAccount', 'openCharge', 'openClient', 'openDoorbell', 'openJournal', 'openKeeper',
    'openKeeperClient', 'openLink', 'openByteRing', 'openPages', 'openRing', 'openServer',
    'openTable',
    'pageArena', 'pagesAccountBytes',
    'reserveFlags', 'NoRoom', 'RoomRefused',
    'serveKeeperChannel', 'serveWhileWaiting',
    'IN_PIECES', 'IN_PLACE', 'LendTimedOut', 'createLendingMemory',
    'lendingBytes', 'openBorrower', 'openLender', 'Fenced', 'LockHeld', 'GONE_BOUND_MS',
    'identitiesBytes', 'openIdentities', 'lockOwned', 'unlockOwned', 'breakOwned',
    'reaches', 'viewReaching', 'bufferReaching', 'copyWithinRun', 'sameRun', 'zero',
    'WrongLayout',
    'channelBytes', 'doorbellBytes', 'journalBytes', 'linkBytes',
    'WriteUnderWay', 'createSeqlockMemory', 'openSeqlock', 'seqlockBytes',
    'ringBytes', 'tableBytes', 'createMemory', 'openMemory', 'joined', 'RunBroken', 'ThreadRunsOn',
    'ringMemoryAt',
    'linkMemoryAt',
    'LOCK_FREE', 'LOCK_HELD', 'LOCK_SLEEPERS', 'openWords', 'openWritersRing', 'wordsBytes',
];
const ADVANCED = [
    'INDEX_FILES', 'PLACE_GRAIN', 'PLACE_WORDS', 'P_ID', 'P_MARK', 'P_OFFSET', 'P_SEGMENT',
    'decodeValue', 'encodeInto', 'encodeValue', 'packFile', 'placeWord', 'readSaved',
    'savedBodyWhole', 'textOf',
    'wordPlace', 'mergeByteChanges', 'createSectionStore', 'createStamps',
    'openTape', 'readThrough', 'TAPE_MARKS_BYTES',
    'timerAt', 'turning', 'viewsTo', 'waitForWake', 'createSpin', 'publish', 'ring', 'wake',
    'waitFor', 'waitForAsync',
];

test('the root and the advanced entry export what the API says, each name in one of them', ()=>{
    assert.deepEqual(Object.keys(root).sort(), [...ROOT].sort());
    assert.deepEqual(Object.keys(advanced).sort(), [...ADVANCED].sort());
});

/**
 * The modules of `src/` each thread of a build loads as it starts, the threads bundled
 * together with their code split, as a host builds them: by the names each imports.
 *
 * @param {Record<string, string>} threads
 * @returns {Promise<Record<string, Set<string>>>}
 */
const loadedBy = async threads=>{
    const { metafile } = await build({ entryPoints: Object.keys(threads).map(name=>({
        in: `thread:${name}`, out: name })), bundle: true, splitting: true, format: 'esm',
    platform: 'neutral', write: false, outdir: '/built', metafile: true, plugins: [{
        name: 'threads', setup(on){
            on.onResolve({ filter: /^thread:/ }, ({ path })=>({ path, namespace: 'thread' }));
            on.onLoad({ filter: /.*/, namespace: 'thread' }, ({ path })=>({
                contents: threads[path.slice('thread:'.length)],
                resolveDir: fileURLToPath(new URL('.', import.meta.url)) }));
        } }] });
    const outputs = /** @type {NonNullable<typeof metafile>} */ (metafile).outputs;
    return Object.fromEntries(Object.keys(outputs).filter(path=>outputs[path].entryPoint
        ?.startsWith('thread:')).map(path=>{
        const files = new Set([path]);
        for (const file of files)
        {
            for (const { path: next, kind } of outputs[file].imports)
            {
                // What `import()` loads is not loaded as the thread starts.
                kind === 'dynamic-import' || files.add(next);
            }
        }
        return [path.replace(/^.*\//, '').replace('.js', ''),
            new Set([...files].flatMap(file=>Object.entries(outputs[file].inputs)
                .filter(([, { bytesInOutput }])=>bytesInOutput > 0)
                .map(([input])=>/** @type {string} */ (input.split('/').at(-1)))))];
    }));
};

test('several threads built as one with their code split: each loads the modules it uses, not'
    + ' all that the root exports, and one that joins no keeper', async()=>{
    /** @param {string} names @param {string} [entry] */
    const using = (names, entry = 'index')=>`import { ${names} } from './${entry}.js';`
        + ` console.log(${names});`;
    const loaded = await loadedBy({ sound: using('openRing'), log: using('openJournal'),
        worker: using('joined'), space: using('openFrames'), stamped: using('createStamps',
            'advanced'), keeping: using('openKeeper, createMemory') });
    const heavy = ['frames.js', 'keeper.js', 'pages.js', 'link.js', 'reader.js', 'memory.js'];
    for (const thread of ['sound', 'log', 'stamped'])
    {
        assert.deepEqual(heavy.filter(file=>loaded[thread].has(file)), [], thread);
    }
    assert.ok(loaded.sound.has('ring.js') && !loaded.sound.has('journal.js'));
    assert.ok(loaded.log.has('journal.js') && loaded.stamped.has('stamps.js'));
    assert.ok(loaded.worker.has('memory.js') && loaded.worker.has('link.js'));
    assert.ok(!loaded.worker.has('keeper.js') && !loaded.worker.has('frames.js'));
    assert.ok(loaded.space.has('frames.js') && !loaded.space.has('keeper.js'));
    assert.ok(loaded.keeping.has('open-keeper.js') && !loaded.keeping.has('keeper.js'),
        'a keeper\'s code comes as one is opened');
});

test('the package names both entries, and docs/api.md lists every name where it is exported',
    async()=>{
        const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url),
            'utf8'));
        assert.deepEqual(Object.keys(manifest.exports), ['.', './advanced']);
        const page = await readFile(new URL('../docs/api.md', import.meta.url), 'utf8');
        const [rootPart, advancedPart] = page.split('## @bottlify/cellar/advanced');
        /** The names a part's table lists, its rows' first cells. @param {string} part */
        const listed = part=>part.split('\n').filter(line=>line.startsWith('| `'))
            .flatMap(line=>[...line.split('|')[1].matchAll(/`([^`]+)`/g)].map(m=>m[1])).sort();
        assert.deepEqual(listed(rootPart), [...ROOT].sort(), 'the root\'s table of docs/api.md');
        assert.deepEqual(listed(advancedPart ?? ''), [...ADVANCED].sort(),
            'the advanced table of docs/api.md');
    });

test('every typed error a call of Cellar throws is exported from the root, so a host tells it'
    + ' by its class, not by its name', async()=>{
    const folder = new URL('./', import.meta.url);
    /** @type {string[]} */
    const typed = [];
    for (const file of await readdir(folder))
    {
        if (!file.endsWith('.js') || /\.(test|itest|fixture)\.js$/.test(file))
        {
            continue;
        }
        const text = await readFile(new URL(file, folder), 'utf8');
        for (const [, name] of text.matchAll(/^export class (\w+) extends \w*Error\b/gm))
        {
            typed.push(name);
        }
    }
    assert.ok(typed.includes('RoomRefused') && typed.length >= 19, `found ${typed.join(', ')}`);
    for (const name of typed)
    {
        assert.equal(typeof /** @type {any} */ (root)[name], 'function', `${name} in the root`);
    }
    // What a place on a RAM held by frames throws is the class the root names.
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const pages = root.openPages({ identity: identity(), memory, at: 0, first: 1, count: 1 });
    pages.take();
    assert.throws(()=>pages.withRoom(1, ()=>pages.take(), ()=>'no page'), (/** @type {any} */ e)=>
        e instanceof root.RoomRefused && e instanceof RangeError && e.why === 'none');
});

/**
 * Every name in a figures answer, nested ones by their path; the holders' and
 * kinds' own names (data, not figures) left out.
 *
 * @param {Record<string, any>} figures @param {string} [at]
 * @returns {string[]}
 */
const namesOf = (figures, at = '')=>Object.entries(figures).flatMap(([name,
    value])=>[`${at}${name}`,
    ...(value && typeof value === 'object' && !Array.isArray(value) && name !== 'holders'
        ? (name === 'kinds' ? Object.values(value).flatMap(kind=>namesOf(kind, `${at}kinds.`))
            : namesOf(value, `${at}${name}.`)) : [])]);

test('every primitive that counts answers figures(), its names by one rule', async()=>{
    const { keeper, reader } = await cacheOf();
    const account = root.openAccount(root.createAccountMemory({ limit: 1 << 20,
        kinds: { a: Infinity } }));
    const { a } = root.createLinkMemory({ capacity: 1024, words: 1, slots: 1 });
    const link = root.openLink(a);
    try
    {
        for (const [who, figures] of Object.entries({ keeper: keeper.figures(),
            reader: reader.figures(),
            account: account.figures(), link: link.figures() }))
        {
            for (const name of namesOf(figures))
            {
                const last = name.split('.').at(-1) ?? '';
                assert.ok(/^[a-z][A-Za-z]*$/.test(last), `${who} ${name}: a name of letters`);
                assert.ok(!last.startsWith('peak'),
                    `${who} ${name}: the peak after what it measures`);
                assert.ok(!last.includes('Peak') || last.endsWith('Peak'),
                    `${who} ${name}: Peak last`);
                assert.ok(!last.includes('Bytes') || /Bytes(Peak)?$/.test(last), `${who} ${name}: Bytes last`);
            }
        }
    }
    finally
    {
        link.close();
    }
});

test('a cancelled watch is silent even when another at the same deadline fires', async()=>{
    const deadline = root.deadlineOf(1);
    let stale = false;
    const watch = advanced.timerAt(deadline, ()=>{ stale = true; });
    watch.clear();
    watch.clear();
    await new Promise(resolve=>advanced.timerAt(deadline, ()=>resolve(undefined)));
    assert.equal(stale, false);
});

test('overlapping waits share a host answer, including a rejection after an earlier timeout',
    async t=>{
        /** @type {(error: unknown) => void} */
        let fail = ()=>{};
        const slow = new Promise((resolve, reject)=>{
            fail = reject;
        });
        const calls = t.mock.method(slow, 'then');
        const never = new Promise(()=>{});
        const wakes = [slow];
        const one = advanced.waitForWake(never, wakes);
        const two = advanced.waitForWake(never, wakes);
        for (let turn = 0; turn < 32; turn++)
        {
            assert.equal(await advanced.waitForWake(Promise.resolve(turn), wakes), turn);
        }
        wakes.length = 0;
        assert.equal(calls.mock.callCount(), 1);
        fail(Error('lost'));
        await Promise.all([assert.rejects(one, /lost/), assert.rejects(two, /lost/)]);
        await assert.rejects(advanced.waitForWake(never, [slow]), /lost/);
    });

test('a server given through the root serves a wait made through the advanced entry', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(8));
    let served = 0;
    const stop = root.serveWhileWaiting(()=>{
        served++;
        Atomics.store(words, 0, 1);
    });
    try
    {
        assert.notEqual(advanced.waitFor(words, 0, 0, 1, root.deadlineOf(2000), 0), 'timed-out');
        assert.ok(served > 0);
    }
    finally
    {
        stop();
    }
});

test('a ...Bytes of 1.4.3 that took a number refuses one, naming the object it takes', ()=>{
    for (const [name, call] of /** @type {[string, (n: any) => number][]} */ ([
        ['quietBytes', root.quietBytes], ['identitiesBytes', root.identitiesBytes],
        ['framesBytes', root.framesBytes], ['pagesAccountBytes', root.pagesAccountBytes]]))
    {
        assert.throws(()=>call(8), (/** @type {any} */ e)=>e instanceof TypeError
            && e.message.includes(name) && /\{/.test(e.message), name);
    }
});

test('the root\'s openKeeper opens by the options of its call, and refuses as the keeper does, by'
    + ' its promise', async()=>{
    const options = { budget: 4 << 20, disk: null };
    const opening = root.openKeeper(options);
    options.budget = -1;
    // Refused by the budget it has now: opened by the one it had.
    const keeper = await opening;
    assert.equal(keeper.figures().reserved, 0);
    keeper.close();
    await assert.rejects(root.openKeeper(options), RangeError);
});
