/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gates whose answer depends on the engine, in a headless Chrome: the
 * ordering gate and its mutants (`src/ordering.cases.fixture.js`), and the
 * host cases (`src/hosts.cases.fixture.js`) on a page's own thread and in a
 * worker, and a ring read in an AudioWorklet, whose scope has no text codec
 * or timers: the public entry must load there. The bodies are the ones node
 * runs; this serves `src/` cross-origin isolated (shared memory takes it),
 * opens it in Chrome and drives the page over the DevTools protocol, so the
 * gate needs a Chrome and nothing else: no package, no driver.
 *
 *   node scripts/browser-gate.mjs
 *
 * `CHROME` names the browser (by default the first of a few usual places);
 * `CELLAR_ORDERING_MS` how long each ordering shape races; and, as for
 * `ordering-mutants.mjs`, `CELLAR_EXPECT_REORDERING=1` says this machine
 * moves plain accesses, so "not measured" fails. The mutants run only where
 * the control tears, as in node. Exits 1 on any failure, a mutant that
 * survives where it must not, or a host case a worker skips.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostCases } from '../src/hosts.cases.fixture.js';
import { MUTANT_RACES, RACE_MS, cutSource, cutSources, fileOf, judgeMutant, mutantCases,
    mutants, orderingCases, raceAgain } from '../src/ordering.cases.fixture.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Whether Chrome and its helpers are a process group the gate ends whole. */
const GROUP = process.platform !== 'win32';
/** The longest any one DevTools call - a case, a worklet - may take: past it, it fails by name. */
const CALL_LIMIT_MS = 120_000;
/** How long after its race code broken on purpose may take to answer, and how often it is raced. */
const BROKEN_LATE_MS = 30_000;
const BROKEN_RACES = 3;
const mustMeasure = process.env.CELLAR_EXPECT_REORDERING === '1';
const raceMs = Number(process.env.CELLAR_ORDERING_MS ?? RACE_MS);

const CHROMES = [
    '/opt/pw-browsers/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const chrome = process.env.CHROME ?? CHROMES.find(path=>existsSync(path));
if (chrome === undefined)
{
    console.error(`browser gate: no Chrome found - set CHROME (looked in ${CHROMES.join(', ')})`);
    process.exit(1);
}

/**
 * The page and its worker: each runs one case of a cases module, by the
 * module's path, its export and the case's name, and answers its verdict.
 */
const RUN = `const run = async ({ module, cases, name, arg })=>(await`
    + ` import(module))[cases][name](arg);`;
const PAGE = '<!doctype html><meta charset="utf-8"><title>Cellar browser gate</title>'
    + `<script type="module">
${RUN}
window.gate = (task, inWorker)=>!inWorker ? run(task) : new Promise((resolve, reject)=>{
    const worker = new Worker('/gate.worker.js', { type: 'module' });
    worker.onmessage = ({ data })=>{
        worker.terminate();
        data.error === undefined ? resolve(data.verdict) : reject(new Error(data.error));
    };
    worker.onerror = event=>reject(new Error(event.message));
    worker.postMessage(task);
});
</script>`;
/**
 * An AudioWorklet's processor that opens a ring from the public entry and
 * answers the sum and count of the records it drains, once three are in.
 */
const WORKLET = `import { openRing } from '/src/index.js';
registerProcessor('cellar-ring', class extends AudioWorkletProcessor {
    constructor(options){
        super();
        this.ring = openRing(options.processorOptions.memory);
        this.sum = 0;
        this.count = 0;
    }
    process(){
        this.ring.drain(record=>{ this.sum += record[0]; this.count++; });
        if (this.count === 3 && !this.said)
        {
            this.said = true;
            this.port.postMessage({ sum: this.sum, count: this.count });
        }
        return true;
    }
});`;
/**
 * An AudioWorklet's processor that reads PCM from a byte ring as an audio thread
 * does: each block what is there, a read ahead that consumes nothing, then a
 * consume of a count that is no chunk's. Atomics.wait in its scope throws and
 * is counted, so a reader's path that waits fails the gate.
 */
const BYTES_WORKLET = `import { openByteRing } from '/src/index.js';
let waited = 0;
const wait = Atomics.wait;
Atomics.wait = (...args)=>{
    waited++;
    return wait(...args);
};
registerProcessor('cellar-bytes', class extends AudioWorkletProcessor {
    constructor(options){
        super();
        this.ring = openByteRing(options.processorOptions.memory);
        this.total = options.processorOptions.total;
        this.scratch = new Uint8Array(1500);
        this.read = 0;
        this.wrong = 0;
        this.step = 0;
    }
    process(){
        const ring = this.ring;
        let there = ring.available();
        while (there > 0 && this.read < this.total)
        {
            const piece = Math.min(there, 300 + (this.step++ % 7) * 150);
            // A read ahead of the next two bytes, consuming nothing.
            if (ring.peek(0, Math.min(there, piece + 2)) < 0 || !ring.copy(this.scratch, 0, piece))
            {
                this.wrong++;
                break;
            }
            for (let k = 0; k < piece; k++)
            {
                this.wrong += this.scratch[k] === ((this.read + k) * 7) % 251 ? 0 : 1;
            }
            ring.consume(piece);
            this.read += piece;
            there -= piece;
        }
        if (this.read >= this.total && !this.said)
        {
            this.said = true;
            this.port.postMessage({ read: this.read, wrong: this.wrong, waited });
        }
        return true;
    }
});`;
/** The page's side: a worker writes the PCM, the worklet reads it, run offline. */
const BYTES_RUN = `(async()=>{
    const { createDoorbell, createRingMemory } = await import('/src/index.js');
    const total = 96000;
    const memory = createRingMemory({ capacity: 1 << 17, bell: createDoorbell(), mode: 'bytes' });
    const source = 'import { openByteRing } from "' + location.origin + '/src/index.js";'
        + 'onmessage = ({ data })=>{ const ring = openByteRing(data.memory);'
        + 'const chunk = new Uint8Array(3840); let written = 0;'
        + 'while (written < data.total) { const length = Math.min(3840, data.total - written);'
        + 'for (let k = 0; k < length; k++) chunk[k] = ((written + k) * 7) % 251;'
        + 'ring.writeWaiting(chunk.subarray(0, length), 5000); written += length; }'
        + 'postMessage(written); };';
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })),
        { type: 'module' });
    const written = new Promise(resolve=>{ worker.onmessage = ({ data })=>resolve(data); });
    worker.postMessage({ memory, total });
    await written;
    worker.terminate();
    const context = new OfflineAudioContext(1, 128 * 64, 48000);
    await context.audioWorklet.addModule('/bytes.worklet.js');
    const node = new AudioWorkletNode(context, 'cellar-bytes', { processorOptions: { memory,
        total } });
    node.connect(context.destination);
    const heard = new Promise(resolve=>{ node.port.onmessage = ({ data })=>resolve(data); });
    await context.startRendering();
    return await Promise.race([heard,
        new Promise(resolve=>setTimeout(()=>resolve({ none: 'no answer from the worklet' }),
            2000))]);
})()`;
/** The page's side: the ring written, the worklet loaded and run offline. */
const WORKLET_RUN = `(async()=>{
    const { createDoorbell, createRingMemory, openRing } = await import('/src/index.js');
    const memory = createRingMemory({ capacity: 1024, bell: createDoorbell() });
    const ring = openRing(memory);
    for (const n of [1, 2, 3]) ring.write(Uint8Array.of(n));
    const context = new OfflineAudioContext(1, 128 * 64, 48000);
    await context.audioWorklet.addModule('/ring.worklet.js');
    const node = new AudioWorkletNode(context, 'cellar-ring', { processorOptions: { memory } });
    node.connect(context.destination);
    const heard = new Promise(resolve=>{ node.port.onmessage = ({ data })=>resolve(data); });
    await context.startRendering();
    return await Promise.race([heard,
        new Promise(resolve=>setTimeout(()=>resolve({ none: 'no answer from the worklet' }),
            2000))]);
})()`;
const WORKER = `${RUN}
self.onmessage = async ({ data })=>{
    try { postMessage({ verdict: await run(data) }); }
    catch (e) { postMessage({ error: String(e?.stack ?? e) }); }
};`;

const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html' };
/** `/src/<file>`, or `/mutant/<n>/<file>`: `src/` with the file mutant n cuts, cut. */
const server = createServer((request, response)=>{
    const path = new URL(request.url ?? '/', 'http://here').pathname;
    const mutant = /^\/mutant\/(\d+)\//.exec(path);
    const file = mutant ? normalize(path.slice(mutant[0].length)) : normalize(path.slice('/src/'.length));
    /** @type {string | undefined} */
    let body;
    if (path === '/')
    {
        body = PAGE;
    }
    else if (path === '/gate.worker.js')
    {
        body = WORKER;
    }
    else if (path === '/ring.worklet.js')
    {
        body = WORKLET;
    }
    else if (path === '/bytes.worklet.js')
    {
        body = BYTES_WORKLET;
    }
    else if ((mutant || path.startsWith('/src/')) && !file.startsWith('..') && existsSync(join(root, 'src', file)))
    {
        body = readFileSync(join(root, 'src', file), 'utf8');
        body = mutant && file === fileOf(mutants[Number(mutant[1])])
            ? cutSource(body, mutants[Number(mutant[1])]) : body;
    }
    response.writeHead(body === undefined ? 404 : 200, {
        'content-type': path === '/' ? TYPES['.html'] : TYPES['.js'],
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
        'cache-control': 'no-store',
    });
    response.end(body ?? 'not here');
});
await new Promise(resolve=>server.listen(0, '127.0.0.1', ()=>resolve(null)));
const origin = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

const profile = mkdtempSync(join(os.tmpdir(), 'cellar-chrome-'));
const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', ...process.getuid?.() === 0 ? ['--no-sandbox'] : [],
    `${origin}/`],
// A group of its own: its helpers, which outlive it and write in its profile,
// are ended with it.
{ stdio: ['ignore', 'ignore', 'pipe'], detached: GROUP });
const started = performance.now();
let failures = 0;
/** Seconds since `from`, said in each step's line: a stall names its own step. @param {number} from */
const took = from=>`${((performance.now() - from) / 1000).toFixed(1)} s`;
try
{
    const endpoint = await new Promise((resolve, reject)=>{
        let said = '';
        browser.stderr.on('data', chunk=>{
            said += chunk;
            const found = /DevTools listening on (ws:\/\/\S+)/.exec(said);
            if (found)
            {
                resolve(found[1]);
            }
        });
        browser.once('exit',
            code=>reject(new Error(`browser gate: ${chrome} exited (${code}): ${said}`)));
        setTimeout(()=>reject(new Error(`browser gate: ${chrome} did not listen in`
            + ` ${CALL_LIMIT_MS / 1000} s: ${said}`)), CALL_LIMIT_MS);
    });
    console.log(`browser gate: Chrome listening in ${took(started)}`);
    const { host } = new URL(endpoint);
    const opening = performance.now();
    const page = await waitForPage(host);
    const version = await (await fetch(`http://${host}/json/version`,
        { signal: AbortSignal.timeout(CALL_LIMIT_MS) })).json();
    console.log(
        `browser gate: ${version.Browser} on ${os.platform()} ${os.arch()}, ${raceMs} ms a race`);
    const cdp = await connect(page.webSocketDebuggerUrl);
    await cdp('Runtime.enable');
    console.log(`browser gate: the page open and attached in ${took(opening)}`);
    /**
     * One case's verdict, on the page or in a worker.
     *
     * @param {{ module: string, cases: string, name: string, arg?: unknown }} task
     * @param {boolean} inWorker
     * @returns {Promise<{ said: string[], fail?: string, notMeasured?: string, skip?: string,
     *     torn?: number }>}
     */
    const gate = async(task, inWorker)=>{
        const asked = performance.now();
        const verdict = await ask(task, inWorker);
        verdict.said.push(`in ${took(asked)}`);
        return verdict;
    };
    /** @type {typeof gate} */
    const ask = async(task, inWorker)=>{
        for (let tries = 0; ; tries++)
        {
            // The page not ready yet is asked again, in its two forms: Chrome opened
            // it from its command line, and the target is listed before its
            // navigation commits, so an evaluate then finds no execution context at
            // all (a protocol error, not an exception of the page); or the context
            // is there and the page's module has not run: window.gate is not there.
            const got = await cdp('Runtime.evaluate',
                { expression: `window.gate(${JSON.stringify(task)}, ${inWorker})`,
                    awaitPromise: true, returnByValue: true })
                .catch(e=>(/Cannot find default execution context/.test(String(e)) ? null
                    : Promise.reject(e)));
            if (got !== null && !got.exceptionDetails)
            {
                return got.result.value;
            }
            if (tries < 50 && (got === null || /window\.gate is not a function/
                .test(got.exceptionDetails.exception?.description ?? '')))
            {
                await new Promise(resolve=>setTimeout(resolve, 100));
                continue;
            }
            if (got === null)
            {
                throw new Error('browser gate: the page has no execution context after 5 s');
            }
            return { said: [],
                fail: `threw: ${got.exceptionDetails.exception?.description
                    ?? got.exceptionDetails.text}` };
        }
    };
    /**
     * The verdict on code broken on purpose, on the page: what it writes over another's words may
     * have a thread of its own go round for ever, and says nothing of the code it was made from.
     * One that has not answered long after its race goes with its page, and is raced again.
     *
     * @param {{ module: string, cases: string, name: string, arg: number }} task
     * @returns {ReturnType<typeof gate>}
     */
    const gateBroken = async task=>{
        for (let race = 1; ; race++)
        {
            /** @type {ReturnType<typeof setTimeout> | undefined} */
            let late;
            const verdict = gate(task, false);
            // Answered by nobody once its page went.
            verdict.catch(()=>{});
            const answered = await Promise.race([verdict, new Promise(resolve=>{
                late = setTimeout(resolve, task.arg + BROKEN_LATE_MS, null);
            })]);
            clearTimeout(late);
            if (answered !== null)
            {
                return answered;
            }
            console.log(`  "${task.name}": broken on purpose, it stood in race ${race}`);
            await cdp('Page.reload');
            if (race === BROKEN_RACES)
            {
                return { said: [], fail: `stood in each of ${race} races` };
            }
        }
    };
    const report = (/** @type {string} */ name, /** @type {string} */ where, /** @type {any} */ verdict,
        /** @type {boolean} */ mayLeave)=>
    {
        const left = verdict.notMeasured ?? verdict.skip;
        const failed = verdict.fail !== undefined || left !== undefined && !mayLeave;
        failures += failed ? 1 : 0;
        const how = verdict.fail !== undefined ? `FAIL: ${verdict.fail}` : left !== undefined
            ? `${failed ? 'FAIL, ' : ''}skip: ${left}` : 'pass';
        console.log(`  ${where}: ${name}:`
            + ` ${how}${verdict.said.length ? ` (${verdict.said.join('; ')})` : ''}`);
        return verdict;
    };

    console.log('ordering, on the page:');
    const ordering = { module: '/src/ordering.cases.fixture.js', cases: 'orderingCases' };
    // The journals' cases, one writer and many, then the control last.
    const journalCases = Object.keys(orderingCases).slice(0, -1);
    const controlCase = Object.keys(orderingCases).at(-1) ?? '';
    for (const journalCase of journalCases)
    {
        report(journalCase, 'page', await gate({ ...ordering, name: journalCase, arg: raceMs },
            false), true);
    }
    const control = report(controlCase, 'page', await gate({ ...ordering, name: controlCase,
        arg: raceMs }, false),
    !mustMeasure);

    console.log('ordering mutants:');
    // Every mutant proved to cut what it names before any races, here as well
    // where the control does not tear.
    const { errors: cutWrong } = cutSources(file=>readFileSync(join(root, 'src', file), 'utf8'));
    for (const wrong of cutWrong)
    {
        console.log(`  ${wrong}: ERROR`);
    }
    failures += cutWrong.length;
    if (cutWrong.length > 0)
    {
        console.log('  not raced: a mutant does not apply');
    }
    else
    {
        // Off a machine that moves plain accesses, only the cases that tear by
        // interleaving alone (the wide table's) are raced.
        const reorders = control.notMeasured === undefined;
        if (!reorders)
        {
            console.log('  the cases that need reordering not measured - this machine does not'
                + ' tear unbracketed copies here');
        }
        // Each case's matched control first: its mutants are judged only where
        // it tears here (`judgeMutant`).
        /** @type {Record<string, any>} */
        const controls = {};
        let measured = 0;
        for (const [name, { ms, reordering }] of Object.entries(mutantCases))
        {
            if (reordering && !reorders)
            {
                continue;
            }
            controls[name] = await gateBroken({ ...ordering, cases: 'mutantControls', name,
                arg: ms });
            const wrong = controls[name].fail ?? (controls[name].torn === undefined
                ? 'it counted no torn copies' : undefined);
            failures += wrong === undefined ? 0 : 1;
            console.log(`  matched control of "${name}": ${wrong === undefined
                ? controls[name].said.join('; ') : `ERROR - ${wrong}`}`);
        }
        for (const [n, mutant] of mutants.entries())
        {
            if (controls[mutant.case] === undefined || controls[mutant.case].fail !== undefined)
            {
                continue;
            }
            let races = 0;
            let verdict;
            for (;;)
            {
                verdict = await gateBroken({ module: `/mutant/${n}/ordering.cases.fixture.js`,
                    cases: 'orderingCases', name: mutant.case, arg: mutantCases[mutant.case].ms });
                if (++races >= MUTANT_RACES || !raceAgain(mutant, verdict, controls[mutant.case]))
                {
                    break;
                }
            }
            const { fails, line } = judgeMutant(mutant, verdict, controls[mutant.case]);
            failures += fails ? 1 : 0;
            measured += (controls[mutant.case].torn ?? 0) > 0 ? 1 : 0;
            console.log(`  ${line}${races > 1 ? `, race ${races}` : ''}`);
        }
        // A machine said to move plain accesses that measures no case's
        // mutants is a gate failing to see what it is for.
        if (mustMeasure && (!reorders || measured === 0))
        {
            console.log('  no case measured on a machine expected to reorder');
            failures++;
        }
    }

    console.log('hosts, on the page and in a worker:');
    const hosts = { module: '/src/hosts.cases.fixture.js', cases: 'hostCases' };
    for (const name of Object.keys(hostCases))
    {
        report(name, 'page', await gate({ ...hosts, name }, false), true);
        // A worker has every part a case asks for: a skip there is the case not run.
        report(name, 'worker', await gate({ ...hosts, name }, true), false);
    }

    console.log('a ring in an AudioWorklet:');
    let asked = performance.now();
    const heard = await cdp('Runtime.evaluate',
        { expression: WORKLET_RUN, awaitPromise: true, returnByValue: true });
    const answer = heard.exceptionDetails ? { none: heard.exceptionDetails.exception?.description
        ?? heard.exceptionDetails.text } : heard.result.value;
    const right = answer.sum === 6 && answer.count === 3;
    failures += right ? 0 : 1;
    console.log(`  worklet: public entry, three records: ${right ? 'pass'
        : `FAIL: ${answer.none ?? JSON.stringify(answer)}`} (in ${took(asked)})`);
    asked = performance.now();
    const pcm = await cdp('Runtime.evaluate',
        { expression: BYTES_RUN, awaitPromise: true, returnByValue: true });
    const read = pcm.exceptionDetails ? { none: pcm.exceptionDetails.exception?.description
        ?? pcm.exceptionDetails.text } : pcm.result.value;
    const whole = read.read === 96000 && read.wrong === 0 && read.waited === 0;
    failures += whole ? 0 : 1;
    console.log(`  worklet: PCM a worker wrote, read from a byte ring in uneven pieces, no`
        + ` wait: ${whole ? 'pass' : `FAIL: ${read.none ?? JSON.stringify(read)}`}`
        + ` (in ${took(asked)})`);
}
catch (e){
    console.error(`browser gate: ${/** @type {Error} */ (e).stack ?? e}`);
    failures++;
}
finally
{
    // Chrome and its helpers ended as a group, then the profile removed. The
    // helpers outlived Chrome and wrote on in its profile (ENOTEMPTY), and the
    // removal's retries back off linearly: 40 of 500 ms waited 410 s before it
    // gave up - the gate's stall after a busy run. Now its tries are bounded
    // to 1.5 s; Windows may still hold a file open (EPERM, EBUSY). A profile
    // left in the temporary folder is said, and is no case failed.
    const exited = browser.exitCode !== null || browser.signalCode !== null ? Promise.resolve()
        : new Promise(resolve=>browser.once('exit', resolve));
    const closing = performance.now();
    try
    {
        if (GROUP && browser.pid !== undefined)
        {
            process.kill(-browser.pid, 'SIGKILL');
        }
        else
        {
            browser.kill();
        }
    }
    catch {
        browser.kill();
    }
    server.close();
    await Promise.race([exited, new Promise(resolve=>setTimeout(resolve, 10_000))]);
    try
    {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    catch (e){
        console.warn(`browser gate: Chrome's profile left at ${profile}: `
            + `${/** @type {Error} */ (e).message}`);
    }
    console.log(`browser gate: Chrome closed and its profile removed in ${took(closing)}`);
}
console.log(`browser gate: ${failures === 0 ? 'passed' : `${failures} failed`} in `
    + `${((performance.now() - started) / 1000).toFixed(1)} s`);
process.exit(failures === 0 ? 0 : 1);

/**
 * The page Chrome opened, once it is listed.
 *
 * @param {string} host
 * @returns {Promise<{ webSocketDebuggerUrl: string }>}
 */
async function waitForPage(host){
    for (let tries = 0; tries < 100; tries++)
    {
        const targets = await (await fetch(`http://${host}/json/list`,
            { signal: AbortSignal.timeout(CALL_LIMIT_MS) })).json();
        const page = targets.find((/** @type {any} */ target)=>target.type === 'page' && target.url.startsWith(origin));
        if (page)
        {
            return page;
        }
        await new Promise(resolve=>setTimeout(resolve, 100));
    }
    throw new Error('browser gate: the page did not open');
}

/**
 * A DevTools protocol session over `url`: a call answers its result, or
 * throws the protocol's error.
 *
 * @param {string} url
 * @returns {Promise<(method: string, params?: object) => Promise<any>>}
 */
async function connect(url){
    const socket = new WebSocket(url);
    await new Promise((resolve, reject)=>{
        socket.onopen = resolve;
        socket.onerror = ()=>reject(new Error(`browser gate: no DevTools session at ${url}`));
        setTimeout(()=>reject(new Error(`browser gate: no DevTools session at ${url} in`
            + ` ${CALL_LIMIT_MS / 1000} s`)), CALL_LIMIT_MS);
    });
    /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
    const waiting = new Map();
    socket.onmessage = ({ data })=>{
        const message = JSON.parse(String(data));
        if (message.method === 'Runtime.exceptionThrown')
        {
            console.error(`  page: ${message.params.exceptionDetails.exception?.description
                ?? message.params.exceptionDetails.text}`);
        }
        const call = waiting.get(message.id);
        waiting.delete(message.id);
        message.error ? call?.reject(new Error(message.error.message))
            : call?.resolve(message.result);
    };
    let id = 0;
    // Every call bounded: a case that hangs fails by name, never a silent wait.
    return (method, params = {})=>new Promise((resolve, reject)=>{
        const mine = ++id;
        const timer = setTimeout(()=>{
            waiting.delete(mine);
            reject(new Error(`browser gate: ${method} not answered in ${CALL_LIMIT_MS / 1000} s`
                + ` (${JSON.stringify(params).slice(0, 160)})`));
        }, CALL_LIMIT_MS);
        waiting.set(mine, { resolve: value=>{
            clearTimeout(timer);
            resolve(value);
        }, reject: error=>{
            clearTimeout(timer);
            reject(error);
        } });
        socket.send(JSON.stringify({ id: mine, method, params }));
    });
}
