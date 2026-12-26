/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long a worker's turns (`Doorbell.turnThen`) stand in WebKit, beside two other ways: a wake
 * alone, and a timer begun in that wake. A worker turns and turns while another
 * thread sends it messages and wakes a wait of its, at a game's pace and as a flood that never lets
 * its row of messages be empty. No engine, no game.
 *
 *     node scripts/webkit-turns.mjs [seconds a case, 20]  in WebKitGTK, where it is installed
 *     node scripts/webkit-turns.mjs 60 --serve            prints the address to open in Safari
 *
 * Says of each its turns, the longest, how many took over 100 ms, and what else the thread did.
 *
 * Then waits on the event loop with a time, by a doorbell and by the engine's own: 10,000 of a
 * minute each, woken before it, and what memory they leave (in WebKitGTK; in Safari the page stands
 * still `HELD_S` after each, for a snapshot of its heap: `waitAsyncImpl`, `DispatchTimer`); and 300
 * of 4 ms that nobody wakes, how late they end.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const BROWSER = '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser';
const SECONDS = Number(process.argv[2] ?? 20);
const SERVE = process.argv.includes('--serve');
/** How long the page stands still for a snapshot, in seconds. */
const HELD_S = 40;
const src = fileURLToPath(new URL('../src', import.meta.url));

const worker = `
import { createDoorbell, openDoorbell } from '/src/bell.js';
const own = new Int32Array(new SharedArrayBuffer(4));
const woken = ()=>{
    const { value } = Atomics.waitAsync(own, 0, 0);
    Atomics.notify(own, 0);
    return value;
};
const bell = openDoorbell(createDoorbell());
const ways = {
    'a wake alone': then=>void woken().then(then),
    'a timer in the wake': then=>void woken().then(()=>void setTimeout(then, 0)),
    'turnThen': then=>bell.turnThen(then),
};
const timedWays = {
    'by the engine': (words, ms)=>Atomics.waitAsync(words, 0, 0, ms).value,
    'no time given': words=>Atomics.waitAsync(words, 0, 0).value,
    'by a doorbell': (words, ms)=>bell.waitAsync(bell.seen(), ms),
};
const timed = async({ timed: way, pace, left, port })=>{
    const own = new Int32Array(new SharedArrayBuffer(4));
    const wait = timedWays[way];
    if (left)
    {
        for (let k = 0; k < 10_000; k++)
        {
            const woken = wait(own, 60_000);
            way === 'by a doorbell' ? bell.ring() : Atomics.notify(own, 0);
            await woken;
        }
        postMessage({});
        return;
    }
    let heard = 0;
    port.onmessage = ()=>{
        heard++;
        for (const until = performance.now() + 0.1; performance.now() < until;);
    };
    // The flood is on, or the thread at rest.
    await new Promise(resolve=>setTimeout(resolve, 50));
    let late = 0;
    let most = 0;
    let n = 0;
    for (const began = performance.now(); n < 300 && performance.now() - began < 10_000; n++)
    {
        const from = performance.now();
        await wait(own, 4);
        const over = performance.now() - from - 4;
        late += over;
        most = Math.max(most, over);
    }
    postMessage({ n, mean: late / n, most, heard });
};
onmessage = ({ data })=>{
    if (data.timed !== undefined)
    {
        timed(data);
        return;
    }
    const { way, pace, port, count, words, blind } = data;
    const seen = new Int32Array(count);
    if (way === undefined)
    {
        const still = new Int32Array(new SharedArrayBuffer(4));
        for (let sent = 0; Atomics.load(seen, 1) === 0;)
        {
            const most = blind ? sent + 20 : pace === 'a flood' ? Atomics.load(seen, 0) + 5000
                : sent + 2;
            for (; sent < most; sent++)
            {
                port.postMessage(sent);
            }
            Atomics.add(words, 0, 1);
            Atomics.notify(words, 0);
            Atomics.wait(still, 0, 0, 1);
        }
        return;
    }
    const said = { turns: 0, longest: 0, over: 0, messages: 0, timers: 0, wakes: 0 };
    port.onmessage = ()=>{
        said.messages++;
        Atomics.add(seen, 0, 1);
        for (const until = performance.now() + (pace === 'a flood' ? 0.1 : 0.02);
            performance.now() < until;);
    };
    setInterval(()=>said.timers++, 5);
    const sleep = ()=>{
        const waited = Atomics.waitAsync(words, 0, Atomics.load(words, 0));
        waited.async ? waited.value.then(()=>{
            said.wakes++;
            sleep();
        }) : void setTimeout(sleep, 0);
    };
    sleep();
    let last = performance.now();
    const go = ()=>{
        const now = performance.now();
        said.turns++;
        said.longest = Math.max(said.longest, now - last);
        said.over += now - last > 100 ? 1 : 0;
        last = now;
        Atomics.load(seen, 1) === 0 ? ways[way](go) : postMessage(said);
    };
    go();
};`;

/** Runs in the page. @param {number} seconds @param {number} held */
const page = async(seconds, held)=>{
    const say = async(/** @type {string} */ line)=>{
        document.body.append(line, document.createElement('br'));
        await fetch('/said', { method: 'POST', body: line });
    };
    await say(navigator.userAgent);
    for (const pace of ['a game\'s pace', 'a flood'])
    {
        for (const way of ['a wake alone', 'a timer in the wake', 'turnThen'])
        {
            const count = new SharedArrayBuffer(8);
            const words = new Int32Array(new SharedArrayBuffer(4));
            const { port1, port2 } = new MessageChannel();
            const threads = [new Worker('/worker.js', { type: 'module' }),
                new Worker('/worker.js', { type: 'module' })];
            const heard = new Promise(resolve=>{
                threads[0].onmessage = event=>resolve(event.data);
                threads[0].onerror = event=>resolve(event.message);
            });
            threads[0].postMessage({ way, pace, port: port1, count, words }, [port1]);
            threads[1].postMessage({ pace, port: port2, count, words }, [port2]);
            await new Promise(resolve=>setTimeout(resolve, seconds * 1000));
            Atomics.store(new Int32Array(count), 1, 1);
            const said = await Promise.race([heard,
                new Promise(resolve=>setTimeout(()=>resolve('no turn in 20 s'), 20_000))]);
            threads.forEach(thread=>thread.terminate());
            await say(`${pace}, ${way}: ${typeof said === 'string' ? said
                : `${said.turns} turns, the longest ${said.longest.toFixed(1)} ms, over 100 ms ${
                    said.over}; ${said.messages} messages, ${said.timers} timers of 5 ms, ${
                    said.wakes} wakes`}`);
        }
    }
    for (const way of ['by the engine', 'no time given', 'by a doorbell'])
    {
        const thread = new Worker('/worker.js', { type: 'module' });
        const done = new Promise(resolve=>{
            thread.onmessage = resolve;
        });
        await say(`memory before, ${way}`);
        thread.postMessage({ timed: way, left: true });
        await done;
        await new Promise(resolve=>setTimeout(resolve, 1000));
        await say(`memory after 10,000 waits woken before their time, ${way}`);
        await new Promise(resolve=>setTimeout(resolve, held * 1000));
        thread.terminate();
    }
    for (const pace of ['calm', 'a flood'])
    {
        for (const way of ['by the engine', 'by a doorbell'])
        {
            const thread = new Worker('/worker.js', { type: 'module' });
            const { port1, port2 } = new MessageChannel();
            const other = new Worker('/worker.js', { type: 'module' });
            const count = new SharedArrayBuffer(8);
            const done = new Promise(resolve=>{
                thread.onmessage = event=>resolve(event.data);
            });
            thread.postMessage({ timed: way, pace, port: port1 }, [port1]);
            if (pace === 'a flood')
            {
                // Sent on and on: nobody counts what was heard.
                other.postMessage({ pace, port: port2, count,
                    words: new Int32Array(new SharedArrayBuffer(4)), blind: true }, [port2]);
            }
            const said = await Promise.race([done,
                new Promise(resolve=>setTimeout(()=>resolve(null), 40_000))]);
            Atomics.store(new Int32Array(count), 1, 1);
            thread.terminate();
            other.terminate();
            await say(`waits of 4 ms, ${pace}, ${way}: ${said === null ? 'none ended in 40 s'
                : `${said.n} ended, late by ${said.mean.toFixed(1)} ms, ${said.most.toFixed(1)
                } at the most; ${said.heard} messages`}`);
        }
    }
    await say('done');
};

if (!SERVE && !existsSync(BROWSER))
{
    console.log(`webkit turns: not run, no ${BROWSER}; --serve prints an address for Safari`);
    process.exit(0);
}
/** What the browser's process of pages holds, in MB. */
const resident = ()=>{
    let most = 0;
    for (const id of readdirSync('/proc').filter(name=>/^\d+$/.test(name)))
    {
        try
        {
            const said = readFileSync(`/proc/${id}/status`, 'utf8');
            most = said.startsWith('Name:\tWebKitWebProces')
                ? Math.max(most, Number(/VmRSS:\s+(\d+)/.exec(said)?.[1] ?? 0)) : most;
        }
        catch {
            // It ended meanwhile.
        }
    }
    return Math.round(most / 1024);
};
const home = mkdtempSync(join(tmpdir(), 'cellar-webkit-turns-'));
/** @type {import('node:child_process').ChildProcess | null} */
let browser = null;
const end = ()=>{
    try
    {
        browser?.pid !== undefined && process.kill(-browser.pid);
    }
    catch {
        // It ended by itself.
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    process.exit(0);
};
const files = new Map([['/worker.js', worker], ['/', `<!doctype html><body style="font: 14px
    monospace"><script type="module">(${page})(${SECONDS}, ${SERVE ? HELD_S : 0})</script>`]]);
const server = createServer((request, response)=>{
    const path = normalize(request.url ?? '/');
    if (request.method === 'POST')
    {
        let body = '';
        request.on('data', part=>(body += part));
        request.on('end', ()=>{
            response.end();
            console.log(body.startsWith('memory') && !SERVE ? `${body}: ${resident()} MB` : body);
            body === 'done' && !SERVE && end();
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
    // A page of localhost with these two has shared memory.
    response.writeHead(200, { 'content-type': path === '/' ? 'text/html' : 'text/javascript',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp' }).end(known ?? readFileSync(file));
});
server.listen(SERVE ? 8123 : 0, '127.0.0.1', ()=>{
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const address = `http://127.0.0.1:${port}/`;
    if (SERVE)
    {
        console.log(`webkit turns: open ${address} in Safari, its window in sight`);
        return;
    }
    browser = spawn('xvfb-run', ['-a', BROWSER, address], { detached: true, stdio: 'ignore',
        env: { PATH: process.env.PATH, HOME: home, JSC_useSharedArrayBuffer: '1',
            LIBGL_ALWAYS_SOFTWARE: '1' } });
});
SERVE || setTimeout(()=>{
    console.log('webkit turns: the page said nothing in time');
    end();
}, (6 * (SECONDS + 25) + 260) * 1000);
