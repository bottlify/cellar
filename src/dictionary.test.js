/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createDictionaryMemory, dictionaryBytes, openDictionary } from './dictionary.js';
import { tableOf } from './identity.fixture.js';

test('a string interned twice, on two openings, has one word; a word reads its string back', ()=>{
    const ids = tableOf(4);
    const memory = createDictionaryMemory({ entries: 16, bytes: 512 });
    const one = openDictionary(memory, { identity: ids.join() });
    const two = openDictionary(memory, { identity: ids.join() });
    const reader = openDictionary(memory);
    const texts = ['draw', 'present', '', 'draw2', 'Кадр', '\ud800 lone', 'ÿé'];
    const words = texts.map(text=>one.intern(text));
    assert.deepEqual(words, [1, 2, 3, 4, 5, 6, 7], 'words from 1, in order');
    assert.deepEqual(texts.map(text=>two.intern(text)), words, 'the other opening finds them');
    assert.deepEqual(words.map(word=>reader.text(word)), texts, 'unit for unit, a lone surrogate'
        + ' and Latin-1 included');
    assert.deepEqual(texts.map(text=>reader.wordOf(text)), words);
    assert.equal(reader.wordOf('absent'), 0);
    assert.equal(reader.text(0), undefined, 'word 0 is no string');
    assert.equal(reader.text(8), undefined, 'a word not published');
    assert.equal(reader.count(), 7);
    // Latin-1 one byte a unit, the rest two: 'draw' 4 + 'present' 7 + 'draw2' 5 + 'Кадр' 8
    // + the lone 12 + 2.
    assert.equal(reader.figures().usedBytes, 4 + 7 + 5 + 8 + 12 + 2);
});

test('a full dictionary refuses visibly, by entries and by bytes, and counts it', ()=>{
    const identity = tableOf(2).join();
    const byEntries = openDictionary(createDictionaryMemory({ entries: 2, bytes: 256 }),
        { identity });
    byEntries.intern('a');
    byEntries.intern('b');
    assert.equal(byEntries.intern('a'), 1, 'a string held is found, full or not');
    assert.throws(()=>byEntries.intern('c'), /^RangeError: dictionary: full - 2 of 2 entries/);
    const byBytes = openDictionary(createDictionaryMemory({ entries: 8, bytes: 6 }), { identity });
    byBytes.intern('abcd');
    assert.throws(()=>byBytes.intern('xyz'), /dictionary: full - 1 of 8 entries, 4 of 6 bytes/);
    assert.equal(byBytes.intern('xy'), 2, 'what fits still goes in');
    assert.equal(byBytes.figures().refused, 1);
    assert.equal(byEntries.figures().refused, 1);
});

test('internIfRoom answers 0 where intern would throw, counted the same; else intern\'s word', ()=>{
    const identity = tableOf(2).join();
    const memory = createDictionaryMemory({ entries: 2, bytes: 256 });
    const names = openDictionary(memory, { identity });
    assert.equal(names.internIfRoom('a'), 1, 'added');
    assert.equal(names.intern('b'), 2);
    assert.equal(names.internIfRoom('b'), 2, 'a string held found, full or not');
    assert.equal(names.internIfRoom('c'), 0, 'full: no word, nothing thrown');
    assert.equal(names.figures().refused, 1, 'counted as intern counts it');
    assert.equal(names.wordOf('c'), 0, 'nothing written');
    assert.equal(names.count(), 2);
    const byBytes = openDictionary(createDictionaryMemory({ entries: 8, bytes: 6 }), { identity });
    byBytes.intern('abcd');
    assert.equal(byBytes.internIfRoom('xyz'), 0, 'by bytes too');
    assert.equal(byBytes.internIfRoom('xy'), 2, 'what fits still goes in');
    assert.equal(byBytes.figures().refused, 1);
    assert.throws(()=>openDictionary(memory).internIfRoom('d'), /reads only/);
});

test('an opening with no identity reads only; a fenced writer interns nothing', ()=>{
    const ids = tableOf(4);
    const memory = createDictionaryMemory({ entries: 4, bytes: 64 });
    assert.throws(()=>openDictionary(memory).intern('x'), /reads only/);
    const identity = ids.join();
    const writer = openDictionary(memory, { identity });
    writer.intern('kept');
    ids.gone(identity.id);
    assert.throws(()=>writer.intern('new'), { name: 'Fenced' });
    assert.equal(writer.intern('kept'), 1, 'a lookup changes nothing, fenced or not');
});

test('a writer said gone holding the lock mid-intern: its entry unpublished, the lock broken, the'
    + ' next intern writes over it', ()=>{
    const ids = tableOf(4, 5);
    const memory = createDictionaryMemory({ entries: 4, bytes: 64 });
    const dead = ids.join();
    const head = new Int32Array(memory.buffer, memory.at, 16);
    // What a writer stopped after its units, its end and its slot leaves: the lock its
    // own, the count not moved.
    const words = new Int32Array(memory.buffer, memory.at + 64, 4 + 8);
    const bytes = new Uint8Array(memory.buffer, memory.at + 64 + 4 * 12, 64);
    bytes.set([0x6e, 0x6f]);
    words[0] = 2;
    // Its slot where 'no' hashes (FNV-1a over its units, 8 slots).
    let hash = 0x811c9dc5;
    for (const unit of [0x6e, 0x6f])
    {
        hash = Math.imul(hash ^ unit, 0x01000193);
    }
    words[4 + (hash & 7)] = 1;
    head[5] = dead.id;
    ids.gone(dead.id);
    const reader = openDictionary(memory);
    assert.equal(reader.count(), 0);
    assert.equal(reader.text(1), undefined, 'never published');
    const writer = openDictionary(memory, { identity: ids.join() });
    assert.equal(writer.intern('other'), 1);
    assert.equal(reader.text(1), 'other');
    assert.equal(writer.intern('no'), 2, 'the stale slot found no string and was passed');
    assert.equal(reader.wordOf('no'), 2);
});

test('dictionaryBytes is the range a placed dictionary takes, to a line', ()=>{
    assert.equal(dictionaryBytes({ entries: 4, bytes: 64 }) % 64, 0);
    assert.throws(()=>dictionaryBytes({ entries: 0, bytes: 64 }), RangeError);
});
