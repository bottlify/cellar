/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The text gate: every text file git tracks is UTF-8 with no byte-order mark,
 * and holds no text that was UTF-8 read as Windows-1252 and written again
 * (a middle dot or a copyright sign come back as two characters each, the
 * first a capital A with a circumflex): an editor or a shell that wrote a file in
 * another encoding fails here, not in a reader's browser. A run of such
 * characters is flagged only where its Windows-1252 bytes decode as UTF-8,
 * which a `µ` or a `·` alone never does. A Mermaid diagram in Markdown holds
 * no semicolon: Mermaid ends a statement there, so a message such as
 * `Read; answer` is cut and GitHub draws a parse error instead of the diagram.
 *
 *   node scripts/text-gate.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const TEXT = /\.(?:js|mjs|cjs|ts|mts|json|md|yml|yaml|html|css|txt)$|^LICENSE$|\/LICENSE$/;
/** Windows-1252's bytes 0x80 to 0x9f, by the character each stands for; the rest are Latin-1. */
const HIGH = new Map([...'€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ']
    .map((character, at)=>[character, 0x80 + at]));
const strict = new TextDecoder('utf-8', { fatal: true });
/** Two or more characters that are all Windows-1252's own above ASCII. */
const SUSPECT = new RegExp(`[\\u00a0-\\u00ff${[...HIGH.keys()].join('')}]{2,}`, 'gu');

/** @param {string} run @returns {Uint8Array | null} its Windows-1252 bytes, or null where it has none */
const bytesOf = run=>{
    const out = new Uint8Array(run.length);
    for (let at = 0; at < run.length; at++)
    {
        const code = run.charCodeAt(at);
        const byte = HIGH.get(run[at]) ?? (code >= 0xa0 && code <= 0xff ? code : -1);
        if (byte < 0)
        {
            return null;
        }
        out[at] = byte;
    }
    return out;
};

/** @param {string} run */
const doubled = run=>{
    const bytes = bytesOf(run);
    if (bytes === null)
    {
        return false;
    }
    try
    {
        strict.decode(bytes);
        return true;
    }
    catch {
        return false;
    }
};

const files = execFileSync('git', ['ls-files'], { cwd: here, encoding: 'utf8' }).split('\n')
    .filter(file=>TEXT.test(file));
/** @type {string[]} */
const wrong = [];
for (const file of files)
{
    const bytes = readFileSync(new URL(file, `file://${here}/`));
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    {
        wrong.push(`${file}: a byte-order mark`);
    }
    let text;
    try
    {
        text = strict.decode(bytes);
    }
    catch {
        wrong.push(`${file}: not UTF-8`);
        continue;
    }
    if (file.endsWith('.md'))
    {
        for (const [, diagram] of text.matchAll(/^```mermaid\n([\s\S]*?)^```/gm))
        {
            for (const line of diagram.split('\n').filter(each=>each.includes(';')))
            {
                wrong.push(`${file}: "${line.trim()}", a semicolon ends a Mermaid statement`);
            }
        }
    }
    for (const [run] of text.matchAll(SUSPECT))
    {
        if (doubled(run))
        {
            wrong.push(`${file}: "${run}", UTF-8 read as Windows-1252`);
        }
    }
}
if (wrong.length > 0)
{
    console.error(`text gate: ${wrong.length} wrong\n  ${wrong.join('\n  ')}`);
    process.exit(1);
}
console.log(`text gate: ${files.length} files, UTF-8 without a BOM, no semicolon in a diagram`);
