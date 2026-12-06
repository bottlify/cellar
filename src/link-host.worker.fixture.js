/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The worker of the link's host case (`hosts.cases.fixture.js`), in a browser
 * or under node: opens side b of the link it is handed with its identity,
 * calls the other side with values of each size and a word call, checks each
 * answer by value, says what it found, then serves the other side's calls -
 * one of which never answers - until it is terminated.
 */

/** This thread's messages: a browser worker's own, or node's port. */
const port = typeof self === 'object' && typeof self.postMessage === 'function'
    ? { send: (/** @type {any} */ data)=>self.postMessage(data),
        on: (/** @type {(data: any) => void} */ take)=>{
            self.onmessage = event=>take(event.data);
        } }
    : await (async()=>{
        const { parentPort } = await import('node:worker_threads');
        const node = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
        return { send: (/** @type {any} */ data)=>node.postMessage(data),
            on: (/** @type {(data: any) => void} */ take)=>node.on('message', take) };
    })();

port.on(async({ end, table, count, sizes, linkModule, identityModule })=>{
    try
    {
        const { openLink } = await import(linkModule);
        const { openIdentities } = await import(identityModule);
        const identity = openIdentities({ memory: table, at: 0, count }).join();
        const link = openLink(end, { w: {
            echo: (/** @type {unknown} */ value)=>value,
            length: (/** @type {string} */ text)=>text.length,
            hang: ()=>new Promise(()=>{}),
        } }, { identity });
        /** @type {string[]} */
        const wrong = [];
        for (const size of sizes)
        {
            const value = { size, text: 'w'.repeat(size), bytes: new Uint8Array(size % 251) };
            const back = link.ask('page', 'echo', [value]);
            if (back.text !== value.text || back.size !== size
                || back.bytes.length !== value.bytes.length)
            {
                wrong.push(`echo of ${size} came back otherwise`);
            }
        }
        link.request[0] = 20;
        link.request[1] = 22;
        link.sendWords();
        link.waitWords();
        if (link.answer[0] !== 42)
        {
            wrong.push(`a word call answered ${link.answer[0]}, not 42`);
        }
        port.send({ id: identity.id, wrong });
        void link.serve();
    }
    catch (e){
        port.send({ error: String(/** @type {any} */ (e)?.stack ?? e) });
    }
});
