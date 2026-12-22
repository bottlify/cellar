/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds what a page loads Cellar from, into dist/:
 *
 *   cellar.js       the root entry, readable; cellar-advanced.js the other, both over
 *                   shared chunks (cellar-shared-*.js), the keeper's loaded as it is opened
 *   cellar.min.js   the same, minified
 *   types/          the declarations of src/, from its JSDoc, its members marked
 *                   internal left out (internal-members.mjs)
 *   checksums.json  each file's sha256
 *
 * The sources in src/ are the package's code as they are; dist/ is for a page
 * that loads them by URL, and what a release carries.
 */

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutInternal } from './internal-members.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST = join(ROOT, 'dist');
const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));

const BANNER = `/*
 * Cellar ${manifest.version}: shared-memory primitives for multithreaded JavaScript.
 * https://github.com/bottlify/cellar
 * Copyright (c) 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 */`;

await rm(DIST, { recursive: true, force: true });
// The root and the advanced entry for a page that loads them by URL, their modules in
// shared chunks: a thread's state (the servers its waits run, the bell's spin) is
// one, whichever entry a call came through.
for (const minify of [false, true])
{
    const suffix = minify ? '.min' : '';
    await build({
        entryPoints: { [`cellar${suffix}`]: join(ROOT, 'src', 'index.js'),
            [`cellar-advanced${suffix}`]: join(ROOT, 'src', 'advanced.js') },
        outdir: DIST,
        chunkNames: `cellar-shared${suffix}-[hash]`,
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        minify,
        legalComments: 'none',
        banner: { js: BANNER },
    });
}
// Both entries as a page loads them: a server given through the root serves a wait
// made through the advanced entry.
for (const suffix of ['', '.min'])
{
    const root = await import(pathToFileURL(join(DIST, `cellar${suffix}.js`)).href);
    const advanced = await import(pathToFileURL(join(DIST, `cellar-advanced${suffix}.js`)).href);
    const words = new Int32Array(new SharedArrayBuffer(8));
    let served = 0;
    const stop = root.serveWhileWaiting(()=>{
        served++;
        Atomics.store(words, 0, 1);
    });
    const end = advanced.waitFor(words, 0, 0, 1, root.deadlineOf(2000), 0);
    stop();
    if (served === 0 || end === 'timed-out')
    {
        throw new Error(`build: cellar${suffix}.js's server did not serve a wait of`
            + ` cellar-advanced${suffix}.js (${end})`);
    }
}
// The declarations of the package's own files, tests and fixtures left out.
execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p', join(ROOT, 'jsconfig.types.json')], { stdio: 'inherit' });
/** @param {string} dir @returns {Promise<string[]>} */
const filesUnder = async dir=>(await Promise.all((await readdir(dir, { withFileTypes: true }))
    .map(entry=>(entry.isDirectory() ? filesUnder(join(dir, entry.name))
        : [join(dir, entry.name)])))).flat();
const typeFiles = await filesUnder(join(DIST, 'types'));
const stripped = withoutInternal(new Map(await Promise.all(typeFiles.map(async file=>
    /** @type {[string, string]} */ ([relative(DIST, file), await readFile(file, 'utf8')])))));
for (const [name, text] of stripped)
{
    await writeFile(join(DIST, name), text);
}
// Read as a consumer reads them, their own declarations checked: a name one of
// them uses without importing it would be \`any\` to a consumer that skips them.
execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--noEmit', '--strict', '--skipLibCheck', 'false', '--target', 'es2022', '--module', 'nodenext',
    '--lib', 'es2024,dom', join(DIST, 'types', 'index.d.ts'), join(DIST, 'types', 'advanced.d.ts')],
{ stdio: 'inherit' });

/** @type {Record<string, string>} */
const sums = {};
for (const file of (await filesUnder(DIST)).sort())
{
    sums[relative(DIST, file)] = createHash('sha256').update(await readFile(file)).digest('hex');
}
await writeFile(join(DIST, 'checksums.json'), `${JSON.stringify({ version: manifest.version,
    files: sums }, null, 2)}\n`);
// What was built is said on stderr: stdout is npm pack's, whose --json a gate reads.
console.error(`cellar ${manifest.version}: ${Object.keys(sums).length} files in dist/`);
