import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
const d = isMainThread ? { T: process.argv[2] + '/src/' } : workerData; const { T } = d;
const { createMemory, openMemory } = await import(T + 'memory.js'); const { openFrames, framesBytes } = await import(T + 'frames.js');
const { openQuiet, quietBytes } = await import(T + 'quiet.js'); const { mapFrame, frameAt, frameBits } = await import(T + 'frame-table.js');
const RING = 48, traced = isMainThread ? new SharedArrayBuffer(4 * (1 + 8 * RING) * 2 * 512) : d.traced, tr = new Int32Array(traced), me = isMainThread ? 9 : d.k; const seq = new Int32Array(isMainThread ? new SharedArrayBuffer(4) : d.seq); let sp0 = -1;
globalThis.TRACE = (space, frame, state, page, gen, buffer) => { if (space > 1) return; const at = (space * 512 + frame) * (1 + 8 * RING), n = Atomics.add(tr, at, 1) % RING, to = at + 1 + n * 8; const w = page > 0 && (page + 1) * 65536 <= buffer.byteLength ? Atomics.load(new Int32Array(buffer, page * 65536, 16384), 1024 * (frame % 3 + 1)) : 0; [Atomics.add(seq, 0, 1), me, state, page, gen, w].forEach((x, i) => { tr[to + i] = x; }); };
const KINDS = ['FREE', 'RES', 'EVICTING', 'WRITING', 'DISK', 'RESTORING', 'ZERO', 'ALIAS'];
const story = (space, frame) => { const at = (space * 512 + frame) * (1 + 8 * RING), n = tr[at], out = []; for (let i = Math.max(0, n - RING); i < n; i++) { const o = at + 1 + (i % RING) * 8; out.push(`${tr[o]} t${tr[o + 1]} ${tr[o + 2] === -1 ? 'page' : KINDS[tr[o + 2] & 7] + (tr[o + 2] >> 3 ? '+' + (tr[o + 2] >> 3) : '')} p${tr[o + 3]} g${tr[o + 4]} w${(tr[o + 5] >>> 0).toString(16)}`); } return '\n   ' + out.join('\n   '); };
const F = 65536, MIB = 1 << 20, FR = 512, SLOTS = 4;
const gen = seed => { let r = seed * 7919 + 1; return n => { r = Math.imul(r, 1103515245) + 12345 | 0; return (r >>> 8) % n; }; };
/** The disk both threads see: four copies a frame, by generation. */
const filed = (sab, which) => { const TAGS = 2 * FR * SLOTS * F, tags = new Int32Array(sab, TAGS), slot = n => { const m = /(\d+)\.(\d+)$/.exec(n); return [which * FR * SLOTS + +m[1] * SLOTS + (+m[2] % SLOTS), (+m[2] + 1) | 0, n]; };
  return { evict: (n, v) => { const [k, g] = slot(n); if (Atomics.compareExchange(tags, k * 2 + 1, 0, 1) !== 0) return false; const had = Atomics.load(tags, k * 2); if (had !== 0 && had !== g) { Atomics.store(tags, k * 2 + 1, 0); return false; } Atomics.store(tags, k * 2, g); new Uint8Array(sab).set(v, k * F); Atomics.store(tags, k * 2 + 1, 0); return true; },
    restore: (n, v) => { const [k, g] = slot(n); if (Atomics.load(tags, k * 2) !== g) throw Error(`DISK ${n}: slot holds ${Atomics.load(tags, k * 2)}`); v.set(new Uint8Array(sab, k * F, F)); return true; },
    drop: n => { const [k, g] = slot(n); Atomics.compareExchange(tags, k * 2, g, 0); } }; };
const openSpace = (run, sp, sab, which) => { const table = new Uint32Array(run.memory.buffer, sp.tableAt, FR); const quiet = openQuiet({ memory: run.memory, at: sp.quietAt, slots: 16, identity: run.identity });
  return { table, quiet, s: openFrames({ memory: run.memory, table, at: sp.at, nullFrame: sp.nullFrame, pages: run.pages, quiet, flags: sp.flags, window: which === 0 && { flags: sp.flags }, pageFile: filed(sab, which) }) }; };
if (isMainThread) {
  const [from, to] = process.argv[3].split('-').map(Number), MS = +(process.argv[4] ?? 4000), THREADS = 3;
  const { memoryDisk } = await import(T + 'disk.fixture.js'); const { watchSegments } = await import(T + 'buddy.js'); let look = null; watchSegments.opened = (k, p, all) => { look = all; };
  for (let seed = from; seed <= to; seed++) { const rnd = gen(seed), log = []; let clock = 1000, bad = '';
    const run = await createMemory({ memory: { hot: 48 * MIB, window: 32 * MIB, limit: 140 * MIB, cacheFloor: seed % 2 ? 8 * MIB : 0 }, threads: 16, watchLeft: seed % 4 === 3 });
    const nullFrame = run.place(F), sab = new SharedArrayBuffer(2 * FR * SLOTS * (F + 8)), stop = new Int32Array(new SharedArrayBuffer(8));
    const spec = [0, 1].map(() => { const sp = { nullFrame, tableAt: run.place(FR * 4), quietAt: run.place(quietBytes({ slots: 16 })), at: run.place(framesBytes({ count: FR, pageCount: run.pages.count })), flags: { at: run.place(FR * 16), bit: 128 } };
      const t = new Uint32Array(run.memory.buffer, sp.tableAt, FR); for (let f = 0; f < FR; f++) mapFrame(t, nullFrame, f, -1); return sp; });
    const mine = spec.map((sp, i) => openSpace(run, sp, sab, i));
    const keeper = await run.openKeeper({ budget: 24 * MIB, segmentBytes: 4 * MIB, disk: memoryDisk(), coldAfterMs: 5000, releaseAfterMs: 2000, now: () => clock });
    const reader = run.reader({ ...keeper.calls }), bodies = new Map(); let names = 0, reads = 0, puts = 0;
    const body = (n, len) => { const b = new Uint8Array(len); b.fill(n * 37 + 11 & 255); b[0] = n & 255; b[len - 1] = n >> 8 & 255; return b; };
    const ws = Array.from({ length: THREADS }, (_, k) => new Worker(new URL(import.meta.url), { workerData: { traced, seq: seq.buffer, T, memory: run.memory, spec, sab, stop: stop.buffer, k, n: THREADS, seed, home: mine[0].s.window.at, stateAt: mine[0].s.windowStateAt } }));
    const said = ws.map(w => new Promise(res => { w.on('message', res); w.on('error', e => res({ error: e.stack.split('\n').slice(0, 6).join(' | ') })); }));
    tr.fill(0); const until = Date.now() + MS;
    try { while (Date.now() < until && !Atomics.load(stop, 1)) { for (let q = 0; q < 12; q++) { const k = rnd(12);
          if (k < 5) { const n = names++, len = [200 + rnd(3000), 4000 + rnd(60000), 60000 + rnd(500000)][rnd(3)]; try { if (reader.put('b/' + n, body(n, len)) === true) { bodies.set(n, len); puts++; } } catch (e) { if (!/room/i.test(e.message)) throw e; } }
          else if (k < 7 && bodies.size > 60) { const n = [...bodies.keys()][rnd(bodies.size)]; keeper.calls.drop?.('b/' + n); bodies.delete(n); }
          else if (k < 11 && bodies.size) { const n = [...bodies.keys()][rnd(bodies.size)]; reader.with('b/' + n, b => { reads++; const w = body(n, bodies.get(n)); if (b.length !== w.length || Buffer.compare(b, w)) { const i = b.findIndex((x, j) => x !== w[j]); throw Error(`BODY ${n} changed at ${i} of ${w.length}, page offset 0x${(b.byteOffset + i) % F}, bytes ${Buffer.from(b.slice(i, i + 16)).toString('hex')}`); } }); }
          else { clock += rnd(1500); keeper.sweep(); } }
        const a = look?.(); a?.segments.forEach((one, at) => { if (!one || !one.buddy) return; one.buddy.end(); for (let p = 0; p < one.reach; p += F) if (!one.buddy.away(p)) { const h = run.pages.holderOf(one.base + p >>> 16); if (h.by !== 'cache') throw Error(`page of segment ${at} held by ${h.by} ${h.name}`); } });
        rnd(6) || mine[0].s.becomeWhole(); mine.forEach(m => m.s.settle()); await new Promise(s => setImmediate(s)); } } catch (e) { bad = e.stack.split('\n').slice(0, 6).join(' | '); }
    Atomics.store(stop, 0, 1); const answers = await Promise.race([Promise.all(said), new Promise(r => setTimeout(r, 20000, ['no answer']))]);
    const wrong = bad || answers.map(a => a.error ?? a.first ?? a).filter(x => typeof x === 'string' && x).join(' ;; '); const aud = mine.map(m => m.s.audit().wrong);
    const fg = mine[0].s.figures();
    console.log(wrong || aud.some(x => x) ? 'SEED' : 'seed', seed, wrong.slice(0, 5000) || 'whole', 'audit', aud.join(), `puts ${puts} reads ${reads} moved ${keeper.figures().moved}`, `evictions ${fg.evictions} in ${fg.pagesIn}`, 'threads', JSON.stringify(answers.map(a => a.counts ?? 0)), 'watched', JSON.stringify(run.pages.watched?.() ?? null));
    await Promise.all(ws.map(w => w.terminate())); try { await keeper.close(); run.close(); } catch {}
  } process.exit(0);
} else { const run = openMemory(d.memory), stop = new Int32Array(d.stop), rnd = gen(d.seed * 31 + d.k); let words = new Int32Array(d.memory.buffer); const reach = at => { if (at + F > words.length * 4) words = new Int32Array(d.memory.buffer); };
  const sp = d.spec.map((s, i) => openSpace(run, s, d.sab, i)), slot = sp.map(x => x.quiet.join()); const have = [new Map(), new Map()], did = [new Map(), new Map()], counts = { map: 0, unmap: 0, own: 0, others: 0, plain: 0, away: 0, fault: 0, later: 0 }; let first = '';
  const mineIs = f => f % d.n === d.k; let v = 1; const flagged = f => { const b = new Uint8Array(d.memory.buffer, d.spec[0].flags.at + f * 16, 16); return (Atomics.load(b, 0) & 128) !== 0; };
  try { while (!Atomics.load(stop, 0)) {
    for (let w = 0; w < 2; w++) { sp[w].quiet.enter(slot[w]); const state = w ? 9 : Atomics.load(words, d.stateAt / 4), seen = new Map();
      for (let q = 0; q < 300; q++) { const f = rnd(FR), own = mineIs(f); if (own && !have[w].has(f)) continue;
        let at; if (!own && seen.has(f) && rnd(2)) at = seen.get(f); else { const bits = frameBits(sp[w].table, f); if (bits & 31) { counts.away++; continue; }
          if (state === 0 && frameBits(sp[w].table, f) === bits) { at = d.home + f * F; counts.plain++; } else if (state === 1 && !flagged(f) && !(frameBits(sp[w].table, f) & 31)) at = d.home + f * F; else at = frameAt(sp[w].table, f); if (at === d.spec[w].nullFrame) continue; seen.set(f, at); } reach(at);
        const word = (at >>> 2) + 1024 * (d.k + 1) + (own ? 0 : 512) + rnd(8) * 0;
        if (own) { const was = Atomics.load(words, word), want = have[w].get(f); if (was !== want) { first ||= `space ${w} frame ${f} read 0x${(was >>> 0).toString(16)}, wrote 0x${(want >>> 0).toString(16)}, state ${state} now ${Atomics.load(words, d.stateAt / 4)}; at ${at === d.home + f * F ? 'home' : 'table'}, table says ${(frameAt(sp[w].table, f) - d.home - f * F) / F} pages from home, bits ${frameBits(sp[w].table, f) & 31}, flagged ${flagged(f)}, word there 0x${(Atomics.load(new Int32Array(d.memory.buffer), (frameAt(sp[w].table, f) >>> 2) + 1024 * (d.k + 1)) >>> 0).toString(16)}, home held by ${JSON.stringify(run.pages.holderOf((d.home >>> 16) + f))}, slots ${Array.from({ length: SLOTS }, (_, q) => { const k = w * FR * SLOTS + f * SLOTS + q; return Atomics.load(new Int32Array(d.sab, 2 * FR * SLOTS * F), k * 2) + ':' + (new Int32Array(d.sab, k * F, F / 4)[1024 * (d.k + 1)] >>> 0).toString(16); })}${story(w, f)}`; Atomics.store(stop, 1, 1); } v = v + 1 & 0xfffff; const x = 0x71000000 | d.k << 20 | v; Atomics.store(words, word, x); have[w].set(f, x); counts.own++; }
        else { Atomics.store(words, word, 0x7e000000 | d.k << 20 | f); Atomics.store(words, at >>> 2, 0x7d000000 | d.k << 20 | f); counts.others++; } }
      sp[w].quiet.leave(slot[w]); }
    for (let q = 0; q < 6; q++) { const w = rnd(2), f = rnd(FR), k = rnd(12) - 2; const g = f - f % d.n + d.k; if (g >= FR) continue;
      if (k < 4 && !have[w].has(g)) { const a = sp[w].s.map(g * F, F); if (a === 'ok') { sp[w].quiet.enter(slot[w]); if (!(frameBits(sp[w].table, g) & 31)) { const at = frameAt(sp[w].table, g); reach(at); counts.fresh = (counts.fresh ?? 0) + 1; const x = Atomics.load(words, (at >>> 2) + 1024 * (d.k + 1)); if (x !== 0 && at !== d.spec[w].nullFrame) { first ||= `FRESH space ${w} frame ${g} is not zero: 0x${(x >>> 0).toString(16)} at page ${at / F}`; Atomics.store(stop, 1, 1); } } sp[w].quiet.leave(slot[w]); have[w].set(g, 0); did[w].set(g, ['map']); counts.map++; } else counts.later++; }
      else if (k < 6 && have[w].has(g) && have[w].size > 125) { if (sp[w].s.unmap(g * F, F)) { have[w].delete(g); counts.unmap++; } }
      else if (k < 9 && have[w].size) { const ks = [...have[w].keys()]; for (let z = 0; z < 8; z++) { const h = ks[rnd(ks.length)]; if (frameBits(sp[w].table, h) & 31) { const a = sp[w].s.fault(h); (did[w].get(h) ?? []).push(a); counts.fault++; } } }
      else { rnd(4) ? sp[w].s.settle() : rnd(2) ? sp[0].s.becomeWhole() : sp[w].s.evictCold(1 + rnd(6)); } } } }
  catch (e) { first ||= e.stack.split('\n').slice(0, 6).join(' | '); Atomics.store(stop, 1, 1); }
  parentPort.postMessage({ first, counts }); }
