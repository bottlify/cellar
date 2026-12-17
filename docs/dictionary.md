# Dictionary - strings that only grow, each named by a word

[Home](../README.md) · [Journal](journal.md) · [Table](table.md)

A dictionary holds strings that are only ever added, each named by a word any thread reads: the names a journal's records carry as numbers (a function's name, an event's kind), written once and looked up by every reader. A record holds the word, and a reader turns it back into its string with no lock and no message.

## Example

```js
// any thread that writes: opened with its thread's identity
import { createDictionaryMemory, openDictionary } from '@bottlify/cellar';
const memory = createDictionaryMemory({ entries: 4096, bytes: 1 << 18 }); // or { ..., memory, at }
const names = openDictionary(memory, { identity: run.identity });
const word = names.intern('present');          // 1, and the same word on every thread after
record.setUint32(0, word, true);
```

```js
// a reader: no identity, no lock
const names = openDictionary(data.names);
names.text(word);           // 'present', once its count is published; undefined before
names.wordOf('present');    // the word, or 0 where it has none
```

## Words and publishing

A word is an entry's place, from 1: a record's word 0 is no string. An entry is the string's UTF-16 units - one byte each where every unit is below 256, two where one is not - so a string comes back unit for unit, a lone surrogate included. A writer writes an entry's units and its end, then the word in the lookup table, then stores the count one more; a reader loads the count before it reads an entry below it. That store and load synchronize, so an entry read is the entry written, and `text(word)` of a word past the count answers `undefined`: an entry is seen only once its count is published. Nothing published is written again, so a reader checks nothing after its copy and holds nothing a writer waits for. `count()` is the last word published.

## Writers

Many writers, any thread each, intern under one lock: an opening with its thread's identity (`openDictionary(memory, { identity })`) interns, one with none reads only and `intern` throws. `intern(text)` looks the string up first with no lock - a string held answers its word, full dictionary or not - and only to add one takes the lock (`lockOwned`), looks again and appends. So the same string interned twice, on one thread or two at once, has one word. A writer said gone is fenced: its next `intern` that would add throws `Fenced`. A writer that stops mid-intern - between its units and the count - leaves nothing to repair: its entry is not counted, the next writer writes over it, and its lock is broken on the way (a lock its holder holds while said gone is broken by the next take, [Lifecycle](lifecycle.md#one-identity-a-thread-and-its-fence)). A table word it wrote past the count reads as a free slot.

## Room

`entries` and `bytes` are fixed when the memory is made; `dictionaryBytes({ entries, bytes })` is the range it takes where it is placed ([Placing a primitive](api.md#placing-a-primitive)). An intern that would pass either throws a `RangeError` naming both and the string's length, and is counted in `figures().refused`; nothing is cut and nothing is dropped quietly. `internIfRoom(text)` is the same intern answering 0 - no string's word - where `intern` would throw, counted the same: for a writer with somewhere else to put the string (a journal that writes the text itself), as `placeIfRoom` is `place`'s ([Spans](spans.md)). A lookup - `wordOf`, and an intern of a string held - makes nothing on the heap. `figures()` answers `entries`, `entriesMost`, `usedBytes`, `roomBytes` and `refused`.

## Tests

[`src/dictionary.itest.js`](../src/dictionary.itest.js) races two writers in workers interning one set of names, each in its own order, against three readers that read every word below each count they load: no reader sees a torn or unpublished entry or a word whose lookup is another, and both writers get the same word for each name. With the count stored before the entry, the gate fails.
