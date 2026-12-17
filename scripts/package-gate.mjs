/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The packed package as a consumer sees it: `npm pack`, install the tarball
 * into a directory of its own, import both entries and answer a call, and
 * typecheck a file that imports them without `skipLibCheck`. Run after
 * `npm run build`; the pack does not run the build again.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
// The npm that runs this gate (`npm run test:package`): where npm itself
// lies differs by platform (beside node on Windows, under lib/ elsewhere).
const npmCli = process.env.npm_execpath;
if (!npmCli)
{
    throw new Error(
        'package gate: run it through npm (npm run test:package), which says where npm is');
}
const work = mkdtempSync(join(tmpdir(), 'cellar-package-'));
try
{
    const packed = JSON.parse(/** @type {string} */ (execFileSync(process.execPath,
        [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', work],
        { cwd: here, encoding: 'utf8' })));
    const tarball = join(work, /** @type {{ filename: string }[]} */ (packed)[0].filename);
    writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'cellar-consumer',
        private: true, type: 'module' }));
    execFileSync(process.execPath,
        [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', tarball],
        { cwd: work, stdio: 'inherit' });
    writeFileSync(join(work, 'check.mjs'), `
        import { createAccountMemory, createChannel, deadlineOf, openAccount, openClient,
            openServer, reaches, serveWhileWaiting, viewReaching } from '@bottlify/cellar';
        import { decodeValue, encodeValue, waitFor } from '@bottlify/cellar/advanced';
        // One thread's servers, whichever entry: a wait of the advanced entry serves them.
        const words = new Int32Array(new SharedArrayBuffer(8));
        let served = 0;
        const stop = serveWhileWaiting(()=>{
            served++;
            Atomics.store(words, 0, 1);
        });
        const end = waitFor(words, 0, 0, 1, deadlineOf(2000), 0);
        stop();
        if (served === 0 || end === 'timed-out')
        {
            throw new Error('a server given through the root did not serve a wait of /advanced');
        }
        const memory = createChannel({ slots: 2, slotBytes: 32 });
        const client = openClient(memory);
        const server = openServer(memory);
        const answered = client.call([1]);
        if (server.serve(request=>[request[0] + 1], { timeoutMs: 0 }) !== 1)
        {
            throw new Error('the server did not answer');
        }
        if ((await answered)[0] !== 2)
        {
            throw new Error('the answer was not read');
        }
        if (decodeValue(encodeValue([1, 'two', null]))[1] !== 'two')
        {
            throw new Error('the codec did not round-trip');
        }
        const account = openAccount(createAccountMemory({ limit: 4096,
            kinds: { a: Infinity } }));
        if (!account.take(4096, 'a'))
        {
            throw new Error('the account did not take');
        }
        const grown = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
        const before = new Uint8Array(grown.buffer);
        grown.grow(1);
        if (!reaches(grown, 2 * 65536)
            || viewReaching(before, grown, 2 * 65536).length !== 2 * 65536)
        {
            throw new Error('the memory did not reach what it holds');
        }
        client.close();
        console.log('package: both entries imported, a call answered, the account taken,'
            + ' a memory reached');
    `);
    execFileSync(process.execPath, [join(work, 'check.mjs')], { cwd: work, stdio: 'inherit' });
    // "sideEffects": false lets a bundler drop a module nothing imports from: true only
    // where importing one does nothing - no global made or changed, nothing left
    // running. Each entry and each module of the package imported alone, in a
    // process of its own.
    const modules = readdirSync(join(work, 'node_modules/@bottlify/cellar/src'))
        .filter(name=>name.endsWith('.js')).map(name=>`@bottlify/cellar/src/${name}`);
    writeFileSync(join(work, 'quiet-import.mjs'), `
        const before = Object.getOwnPropertyNames(globalThis).sort().join();
        const resources = process.getActiveResourcesInfo().length;
        await import(process.argv[2]);
        if (Object.getOwnPropertyNames(globalThis).sort().join() !== before)
        {
            throw new Error(process.argv[2] + ' changed the globals as it was imported');
        }
        if (process.getActiveResourcesInfo().length !== resources)
        {
            throw new Error(process.argv[2] + ' left something running as it was imported');
        }
    `);
    const manifest = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
    if (manifest.sideEffects !== false)
    {
        throw new Error('package: "sideEffects": false is not said');
    }
    for (const entry of ['@bottlify/cellar', '@bottlify/cellar/advanced'])
    {
        execFileSync(process.execPath, [join(work, 'quiet-import.mjs'), entry],
            { cwd: work, stdio: 'inherit' });
    }
    for (const one of modules)
    {
        // A module, not an entry: reached by its path in the package.
        // As a file URL: `import` takes a bare name or a URL, and a Windows
        // path (`C:\...`) reads as a URL of the scheme `c:`.
        execFileSync(process.execPath, [join(work, 'quiet-import.mjs'),
            pathToFileURL(join(work, 'node_modules', one)).href], { cwd: work, stdio: 'inherit' });
    }
    console.log(`package: both entries and ${modules.length} modules imported with no effect`);
    writeFileSync(join(work, 'check.ts'), `
        import { createChannel, openClient } from '@bottlify/cellar';
        import { decodeValue } from '@bottlify/cellar/advanced';
        const memory = createChannel({ slots: 2, slotBytes: 32 });
        const client = openClient(memory);
        const value: unknown = decodeValue(new Uint8Array());
        void client;
        void value;
    `);
    writeFileSync(join(work, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
        target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true,
        noEmit: true, skipLibCheck: false, types: ['node'],
        typeRoots: [join(here, 'node_modules/@types')] }, include: ['check.ts'] }));
    execFileSync(process.execPath, [join(here, 'node_modules/typescript/bin/tsc'),
        '-p', join(work, 'tsconfig.json')], { cwd: work, stdio: 'inherit' });
    console.log('package: both entries typecheck without skipLibCheck');
}
finally
{
    rmSync(work, { recursive: true, force: true });
}
