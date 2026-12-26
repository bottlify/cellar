/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The wakes a WebKit worker loses (`src/lost-turns.js`), in WebKit itself, which no other gate
 * runs: two threads hand a turn to and fro through a doorbell, and a worker compiles a module
 * again and again, each with the guard and with the platform's own wait. The guarded must never
 * stand; that the bare ones do says the engine loses wakes still, and the guard is wanted.
 * Before them the host case of a thread's turns (`src/hosts.cases.fixture.js`), in a worker and
 * on the page: WebKit alone runs a worker's wakes before all its timers.
 *
 *     apt-get install -y webkit2gtk-driver xvfb
 *     node scripts/webkit-wakes.mjs [seconds a case, 10]
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const BROWSER = '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser';
const SECONDS = Number(process.argv[2] ?? 10);
/** The longest a guarded case may stand, in ms: its timer's step many times over. */
const STANDS_MS = 500;
const src = fileURLToPath(new URL('../src', import.meta.url));

/** Runs in each worker: `what` again and again, `count[0]` moved each time. */
const worker = `
import { createDoorbell, openDoorbell, turning } from '/src/bell.js';
const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 4, 1,
    2, 0, 11);
onmessage = async({ data: { what, count, turn, bells } })=>{
    const words = new Int32Array(turn);
    const [mine, its] = bells.map(openDoorbell);
    if (what === 'waker')
    {
        for (let n = 1; ; n++)
        {
            Atomics.store(words, 0, n);
            Atomics.notify(words, 0);
            mine.ring();
            for (let seen = its.seen(); Atomics.load(words, 1) !== n; seen = its.seen())
            {
                its.wait(seen, 100);
            }
            Atomics.add(count, 0, 1);
        }
    }
    for (let n = 1; ; n++)
    {
        if (what === 'compile' || what === 'compile, guarded')
        {
            const module = WebAssembly.compile(wasm);
            await (what === 'compile' ? module : turning(module));
            Atomics.add(count, 0, 1);
            continue;
        }
        for (let seen = mine.seen(); Atomics.load(words, 0) !== n; seen = mine.seen())
        {
            const bare = what === 'wait' ? Atomics.waitAsync(words, 0, n - 1) : null;
            await (bare === null ? mine.waitAsync(seen) : bare.value);
        }
        Atomics.store(words, 1, n);
        its.ring();
    }
};`;

/** The host case of turns, in a worker: posts its verdict. */
const TURNS = 'turns one after another leave the thread its timers';
const turnsWorker = `
import { hostCases } from '/src/hosts.cases.fixture.js';
hostCases[${JSON.stringify(TURNS)}]().then(postMessage);`;

/**
 * Runs in the page: each case for a while, and how it stood.
 *
 * @param {number} seconds @param {string} turns
 */
const page = async(seconds, turns)=>{
    const { hostCases } = await import(/** @type {any} */ ('/src/hosts.cases.fixture.js'));
    const inWorker = await new Promise(resolve=>{
        const thread = new Worker('/turns.js', { type: 'module' });
        thread.onmessage = event=>resolve(event.data);
        thread.onerror = event=>resolve({ said: [], fail: event.message });
    });
    for (const [where, verdict] of [['worker', inWorker], ['page', await hostCases[turns]()]])
    {
        await fetch('/said', { method: 'POST', body: JSON.stringify({ where, verdict }) });
    }
    const { createDoorbell } = await import(/** @type {any} */ ('/src/bell.js'));
    for (const what of ['wait', 'wait, guarded', 'compile', 'compile, guarded'])
    {
        const count = new Int32Array(new SharedArrayBuffer(4));
        const turn = new SharedArrayBuffer(8);
        const bells = [createDoorbell(), createDoorbell()];
        const threads = (what.startsWith('wait') ? [what, 'waker'] : [what]).map(one=>{
            const thread = new Worker('/worker.js', { type: 'module' });
            thread.postMessage({ what: one, count, turn, bells });
            return thread;
        });
        let last = 0;
        let since = performance.now();
        let stood = 0;
        for (const until = since + seconds * 1000; performance.now() < until;)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
            const now = Atomics.load(count, 0);
            // From the first round on: a worker takes its time to start.
            stood = now === last && now > 0 ? Math.max(stood, performance.now() - since) : stood;
            since = now === last && now > 0 ? since : performance.now();
            last = now;
        }
        threads.forEach(thread=>thread.terminate());
        await fetch('/said', { method: 'POST', body: JSON.stringify({ what, rounds: last,
            stood: Math.round(stood) }) });
    }
    await fetch('/said', { method: 'POST', body: '{}' });
};

if (!existsSync(BROWSER))
{
    console.log(`webkit wakes: not run, no ${BROWSER}`);
    process.exit(0);
}
const home = mkdtempSync(join(tmpdir(), 'cellar-webkit-'));
/** @type {import('node:child_process').ChildProcess | null} */
let browser = null;
let failed = false;
/** @param {string} [why] */
const end = why=>{
    if (why !== undefined)
    {
        console.log(`webkit wakes: ${why}`);
        failed = true;
    }
    try
    {
        browser?.pid !== undefined && process.kill(-browser.pid);
    }
    catch {
        // It ended by itself.
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    process.exit(failed ? 1 : 0);
};
const files = new Map([['/worker.js', worker], ['/turns.js', turnsWorker],
    ['/', `<!doctype html><script type="module">(${page})(${SECONDS},
        ${JSON.stringify(TURNS)})</script>`]]);
const server = createServer((request, response)=>{
    const path = normalize(request.url ?? '/');
    if (request.method === 'POST')
    {
        let body = '';
        request.on('data', part=>(body += part));
        request.on('end', ()=>{
            response.end();
            const { what, rounds, stood, where, verdict } = JSON.parse(body);
            if (verdict !== undefined)
            {
                failed ||= verdict.fail !== undefined;
                console.log(`  turns, ${where}: ${[...verdict.said,
                    ...verdict.fail === undefined ? [] : [`${verdict.fail}  FAILED`]].join('; ')}`);
                return;
            }
            if (what === undefined)
            {
                end();
                return;
            }
            const guarded = what.endsWith('guarded');
            const bad = rounds === 0 || (guarded && stood > STANDS_MS);
            failed ||= bad;
            console.log(`  ${what.padEnd(20)} ${String(rounds).padStart(9)} rounds, stood ${stood}`
                + ` ms at the most${bad ? '  FAILED' : guarded || stood < STANDS_MS ? ''
                    : ': a wake lost'}`);
        });
        return;
    }
    const known = files.get(path);
    const file = join(src, path.slice('/src'.length));
    if (known === undefined && !(path.startsWith('/src/') && existsSync(file)))
    {
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { 'content-type': path === '/' ? 'text/html' : 'text/javascript',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp' }).end(known ?? readFileSync(file));
});
server.listen(0, '127.0.0.1', ()=>{
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    browser = spawn('xvfb-run', ['-a', BROWSER, `http://127.0.0.1:${port}/`], { detached: true,
        stdio: 'ignore', env: { PATH: process.env.PATH, HOME: home,
            JSC_useSharedArrayBuffer: '1', LIBGL_ALWAYS_SOFTWARE: '1' } });
    browser.on('error', error=>end(`no browser: ${error.message}`));
});
setTimeout(()=>end('the page said nothing in time'), (4 * SECONDS + 60) * 1000);
