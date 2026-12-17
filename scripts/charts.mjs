/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Draws the charts of the README and docs/benchmarks.md into docs/: bars of
 * what was measured, each pair plain JS against Cellar. The numbers are
 * docs/benchmarks.md's tables - "Against plain JS" (`scripts/bench-vs-js.mjs`)
 * and "RPC and memory" (`examples/memory.mjs`); measured again, they are
 * changed here and in the tables together.
 *
 *   node scripts/charts.mjs
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DOCS = join(ROOT, 'docs');

/**
 * @typedef {Object} Pair
 * @property {string} what
 * @property {number} plain  plain JS's
 * @property {number} cellar
 * @property {string} [plainName]  what plain JS used; postMessage where not said
 * @property {string} [cellarName]  what Cellar used; Cellar where not said
 */

/** @param {string} text */
const escape = text=>text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/**
 * A chart of pairs of bars, each pair on its own scale, the ratio beside it:
 * "less" where Cellar's bar is the shorter, "more" where plain JS's is.
 *
 * @param {{ title: string, note: string, unit: string, pairs: Pair[], better: string }} chart
 */
function chartOf({ title, note, unit, pairs, better }){
    const width = 720;
    const left = 170;
    const barMax = 440;
    const rowHeight = 28;
    const heading = 26;
    const pairGap = 16;
    const top = 72;
    const pairHeight = heading + 2 * rowHeight + pairGap;
    const height = top + pairs.length * pairHeight;
    /** @type {string[]} */
    const parts = [];
    pairs.forEach((pair, index)=>{
        const y = top + index * pairHeight;
        const scale = Math.max(pair.plain, pair.cellar);
        const ratio = pair.cellar === 0 ? `${pair.plain} to 0`
            : pair.plain >= pair.cellar ? `${(pair.plain / pair.cellar).toFixed(pair.plain / pair.cellar >= 10 ? 0 : 1)}x less`
                : `${(pair.cellar / pair.plain).toFixed(1)}x more`;
        parts.push(`<text class="what" x="16" y="${y + 16}">${escape(pair.what)}`
            + `<tspan class="ratio" dx="10">${escape(ratio)}</tspan></text>`);
        [[pair.plainName ?? 'postMessage', pair.plain, 'plain'],
            [pair.cellarName ?? 'Cellar', pair.cellar, 'cellar']]
            .forEach(([name, value, kind], row)=>{
                const barY = y + heading + row * rowHeight;
                const length = Math.max(2, Math.round(barMax * Number(value) / scale));
                parts.push(`<text class="arm" x="${left - 8}" y="${barY + 16}"`
                    + ` text-anchor="end">${name}</text>`);
                parts.push(`<rect class="${kind}" x="${left}" y="${barY}" width="${length}"`
                    + ` height="${rowHeight - 10}" rx="3"/>`);
                parts.push(`<text class="value" x="${left + length + 8}"`
                    + ` y="${barY + 16}">${value} ${escape(unit)}</text>`);
            });
    });
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escape(title)}">
<style>
  .bg { fill: #ffffff; } .title { fill: #1c2421; font: 600 17px system-ui, sans-serif; }
  .note, .arm, .ratio { fill: #5d6a65; font: 13px system-ui, sans-serif; }
  .what { fill: #1c2421; font: 600 14px system-ui, sans-serif; }
  .value { fill: #1c2421; font: 13px ui-monospace, monospace; }
  .plain { fill: #a3aaa6; } .cellar { fill: #0f7a5c; }
  @media (prefers-color-scheme: dark) {
    .bg { fill: #0d1117; } .title, .what, .value { fill: #e4ebe7; }
    .note, .arm, .ratio { fill: #93a39c; } .plain { fill: #4b5551; } .cellar { fill: #43c59b; }
  }
</style>
<rect class="bg" width="100%" height="100%" rx="8"/>
<text class="title" x="16" y="30">${escape(title)}</text>
<text class="note" x="16" y="52">${escape(note)} · ${escape(better)}</text>
${parts.join('\n')}
</svg>
`;
}

await mkdir(DOCS, { recursive: true });
const VS_JS = 'Cellar 2.0.0, node 24, a 4-vCPU x86 VM, medians of 3 runs';
await writeFile(join(DOCS, 'threads.svg'), chartOf({
    title: 'Work handed to another thread',
    note: VS_JS,
    better: 'lower is better',
    unit: 'us',
    pairs: [
        { what: 'A call of 3 numbers, answered', plain: 33.7, cellar: 1.42,
            plainName: 'postMessage', cellarName: 'link ask' },
        { what: 'A call with a string, answered', plain: 34.1, cellar: 1.9,
            plainName: 'postMessage', cellarName: 'link ask' },
        { what: 'A burst of 32 calls, in order', plain: 130.1, cellar: 3.83,
            plainName: '32 postMessage', cellarName: 'link tellEach' },
        { what: 'A 64 B record, read whole', plain: 5.03, cellar: 0.57,
            plainName: 'postMessage', cellarName: 'ring' },
        { what: '64 KiB handed over and read', plain: 21.6, cellar: 2.38,
            plainName: 'slice + transfer', cellarName: 'lending' },
        { what: '16 words written and read whole', plain: 1.86, cellar: 0.32,
            plainName: 'snapshot posted', cellarName: 'seqlock' },
    ],
}));
await writeFile(join(DOCS, 'latency.svg'), chartOf({
    title: 'A round trip between two threads',
    note: 'Cellar 1.1.1, node 22, a 4-core x86 VM, medians of 3 runs',
    better: 'lower is better',
    unit: 'us',
    pairs: [
        { what: 'A small call', plain: 37.6, cellar: 2.0 },
        { what: 'An event and its answer', plain: 44, cellar: 2.0 },
    ],
}));
await writeFile(join(DOCS, 'memory.svg'), chartOf({
    title: 'Summing 8 MiB of samples in a worker, 200 times',
    note: 'Cellar 2.0.0, node 26, Apple M1, medians of 3 runs',
    better: 'lower is better',
    unit: '',
    pairs: [
        { what: 'Peak resident (MiB)', plain: 170, cellar: 73, cellarName: 'channel' },
        { what: 'Worker collections', plain: 50, cellar: 0, cellarName: 'channel' },
        { what: 'Time a sum (ms)', plain: 1.86, cellar: 1.17, cellarName: 'channel' },
    ],
}));
console.log('charts: docs/threads.svg, docs/latency.svg, docs/memory.svg');
