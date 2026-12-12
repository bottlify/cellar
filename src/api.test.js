/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as root from './index.js';
import * as advanced from './advanced.js';
import { cacheOf } from './cache.fixture.js';

/**
 * The API written down: a name added, taken away or moved between the root
 * and the advanced entry is a change to the contract, made here on purpose
 * and in docs/api.md with it, never by the way.
 */
const ROOT = [
    'ACCOUNT_UNIT', 'ChannelClosed', 'ChannelFailed', 'ChannelNotAnswered', 'ChannelNotSent',
    'FRAME_BYTES', 'FRAME_CHECK', 'FRAME_CLOSED', 'FRAME_ENTRY_BITS', 'FRAME_OUT', 'FRAME_SEAM',
    'FRAME_TRIMMED', 'FRAMES_MOST', 'MOST_PINS', 'DETACHED_MOST', 'deltaOf', 'entryBytesFor',
    'frameAt', 'frameBits', 'frameDelta', 'framesBytes', 'isUnmapped', 'mapFrame',
    'markFrameClosed',
    'markSeams', 'openFrames', 'openQuiet', 'placeOf', 'quietBytes', 'readPlace',
    'LinkClosed', 'LinkNotAnswered', 'LinkNotSent', 'PAGE_BYTES',
    'RUN_HOLDER',
    'RingClosed', 'SPIN_MS', 'accountBytes', 'answerKeeper', 'createAccountMemory',
    'createArena', 'createChannel',
    'createDoorbell', 'CannotWait',
    'createJournalMemory', 'createLinkMemory', 'createReader', 'createRingMemory', 'createSpin',
    'createTableMemory', 'deadlineOf', 'grainsOf', 'keeperWords', 'linkCarrier', 'mayWait',
    'memoryBytes',
    'openAccount', 'openCharge', 'openClient', 'openDoorbell', 'openJournal', 'openKeeper',
    'openKeeperClient', 'openLink', 'openByteRing', 'openPages', 'openRing', 'openServer',
    'openTable',
    'pageArena', 'pagesAccountBytes', 'publish',
    'reserveFlags', 'NoRoom',
    'ring', 'serveKeeperChannel', 'wake', 'waitFor', 'waitForAsync', 'whileWaiting',
    'IN_PIECES', 'IN_PLACE', 'LEND', 'MOST_PIECES', 'LendTimedOut', 'createLendingMemory',
    'lendingBytes', 'openBorrower', 'openLender', 'Fenced', 'LockHeld', 'GONE_BOUND_MS',
    'identitiesBytes', 'openIdentities', 'lockOwned', 'unlockOwned', 'breakOwned',
    'reaches', 'viewReaching', 'bufferReaching', 'WrongLayout',
    'channelBytes', 'doorbellBytes', 'journalBytes', 'linkBytes',
    'WriteUnderWay', 'createSeqlockMemory', 'openSeqlock', 'seqlockBytes',
    'ringBytes', 'tableBytes', 'createMemory', 'openMemory', 'joined', 'RunBroken', 'ringMemoryAt',
    'LOCK_FREE', 'LOCK_HELD', 'LOCK_SLEEPERS', 'openWords', 'openWritersRing', 'wordsBytes',
];
const ADVANCED = [
    'INDEX_FILES', 'PLACE_GRAIN', 'PLACE_WORDS', 'P_ID', 'P_MARK', 'P_OFFSET', 'P_SEGMENT',
    'decodeValue', 'encodeInto', 'encodeValue', 'packFile', 'placeWord', 'readSaved', 'textOf',
    'wordPlace',
];

test('the root and the advanced entry export what the API says, each name in one of them', ()=>{
    assert.deepEqual(Object.keys(root).sort(), [...ROOT].sort());
    assert.deepEqual(Object.keys(advanced).sort(), [...ADVANCED].sort());
});

test('the package names both entries, and docs/api.md lists every name where it is exported',
    async()=>{
        const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url),
            'utf8'));
        assert.deepEqual(Object.keys(manifest.exports), ['.', './advanced']);
        const page = await readFile(new URL('../docs/api.md', import.meta.url), 'utf8');
        const [rootPart, advancedPart] = page.split('## @bottlify/cellar/advanced');
        for (const name of ROOT)
        {
            assert.ok(rootPart.includes(`\`${name}\``),
                `${name} in the root's part of docs/api.md`);
        }
        for (const name of ADVANCED)
        {
            assert.ok(advancedPart?.includes(`\`${name}\``),
                `${name} in the advanced part of docs/api.md`);
        }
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
