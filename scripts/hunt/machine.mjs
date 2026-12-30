const T = process.argv[2] + '/src/', seeds = process.argv[3].split('-').map(Number), STEPS = +(process.argv[4] ?? 3000);
const { watchSegments } = await import(T + 'buddy.js'); const { createMemory } = await import(T + 'memory.js');
const { memoryDisk } = await import(T + 'disk.fixture.js'); const { openFrames, framesBytes } = await import(T + 'frames.js');
const { openQuiet, quietBytes } = await import(T + 'quiet.js'); const { mapFrame } = await import(T + 'frame-table.js');
const F = 65536, MIB = 1 << 20; let look = null; watchSegments.opened = (k, past, all) => { look = all; };
for (let seed = seeds[0]; seed <= (seeds[1] ?? seeds[0]); seed++) {
  let r = seed * 7919; const rnd = n => { r = Math.imul(r, 1103515245) + 12345 | 0; return (r >>> 8) % n; };
  let clock = 1000, log = [], step = 0; const counts = {}; const hot = 48 * MIB, window = 32 * MIB;
  const run = await createMemory({ memory: { hot, window, limit: 3 * hot, cacheFloor: rnd(2) ? 8 * MIB : 0 }, threads: 16 });
  const nullFrame = run.place(F);
  const space = (wants, frames) => { const tableAt = run.place(frames * 4), quietAt = run.place(quietBytes({ slots: 8 })), at = run.place(framesBytes({ count: frames, pageCount: run.pages.count }));
    const table = new Uint32Array(run.memory.buffer, tableAt, frames); for (let f = 0; f < frames; f++) mapFrame(table, nullFrame, f, -1);
    const quiet = openQuiet({ memory: run.memory, at: quietAt, slots: 8, identity: run.identity }), disk = new Map(), flags = { at: run.place(frames * 16), bit: 128 };
    return { frames, table, quiet, s: openFrames({ memory: run.memory, table, at, nullFrame, pages: run.pages, quiet, flags, window: wants && { flags }, pageFile: { evict: (n, v) => { disk.set(n, v.slice()); return true; }, restore: (n, v) => { v.set(disk.get(n)); return true; }, drop: n => disk.delete(n) } }), on: new Map() }; };
  const spaces = [space(true, 512), space(false, 512)];
  const keeper = await run.openKeeper({ budget: 24 * MIB, segmentBytes: 4 * MIB, disk: memoryDisk(), coldAfterMs: 5000, releaseAfterMs: 2000, now: () => clock });
  const reader = run.reader({ ...keeper.calls }); const bodies = new Map(), placed = []; let names = 0;
  const body = (n, len) => { const b = new Uint8Array(len); b.fill(n * 37 + 11 & 255); b[0] = n & 255; b[len - 1] = n >> 8 & 255; return b; };
  const check = () => { const a = look(), owner = new Map();
    const claim = (from, bytes, who) => { for (let p = Math.floor(from / F); p < Math.ceil((from + bytes) / F); p++) { if (owner.has(p)) throw Error(`page ${p} is ${owner.get(p)}'s and ${who}'s`); owner.set(p, who); const by = run.pages.holderOf(p).by; if (by !== 'cache') throw Error(`page ${p} of ${who} is held by ${by} ${run.pages.holderOf(p).name ?? ''}`); } };
    a.segments.forEach((one, at) => { if (!one) return; if (one.buddy === null) return claim(one.base, one.reach, 'own ' + at);
      claim(one.lists, 4, 'lists ' + at); one.buddy.end(); let away = 0;
      for (let p = 0; p < one.reach; p += F) { if (one.buddy.away(p)) away++; else claim(one.base + p, F, `segment ${at}+${p / F}`); }
      if (away !== one.away) throw Error(`segment ${at}: ${away} pages away, ${one.away} counted`);
      one.buddy.bodies((o, id) => { if (o + one.buddy.lengthOf(o) > one.reach) throw Error('body past reach'); for (let p = Math.floor(o / F) * F; p < o + one.buddy.lengthOf(o); p += F) if (one.buddy.away(p)) throw Error('body on a page away'); }); });
    for (const sp of spaces) { const w = sp.s.audit().wrong; if (w) throw Error('frames wrong ' + w); } };
  const act = { put() { const n = names++, len = [200 + rnd(3000), 4000 + rnd(60000), 60000 + rnd(500000), 1 + rnd(3 * MIB)][rnd(20) ? rnd(3) : 3]; let ok; try { ok = reader.put('b/' + n, body(n, len)); } catch (e) { ok = e.message; } if (ok === true) bodies.set(n, len); return [n, len, ok]; },
    drop() { const k = [...bodies.keys()]; if (!k.length) return; const n = k[rnd(k.length)]; keeper.calls.drop?.('b/' + n); bodies.delete(n); return n; },
    read() { const k = [...bodies.keys()]; if (!k.length) return; const n = k[rnd(k.length)]; reader.with('b/' + n, b => { const w = body(n, bodies.get(n)); if (b.length !== w.length || Buffer.compare(b, w)) throw Error(`body ${n} is changed at ${b.findIndex((x, i) => x !== w[i])} of ${w.length}`); }); return n; },
    map() { const sp = spaces[rnd(2)], f = rnd(sp.frames - 40), n = 1 + rnd(rnd(4) ? 8 : 40); const a = sp.s.map(f * F, n * F); return [spaces.indexOf(sp), f, n, a]; },
    unmap() { const sp = spaces[rnd(2)], f = rnd(sp.frames - 40), n = 1 + rnd(40); return [spaces.indexOf(sp), f, n, sp.s.unmap(f * F, n * F)]; },
    touch() { const sp = spaces[rnd(2)], f = rnd(sp.frames); return [f, sp.s.fault(f)]; },
    settle() { spaces.forEach(sp => sp.s.settle()); }, whole() { return spaces[0].s.becomeWhole(); },
    sweep() { clock += rnd(1500); keeper.sweep(); }, cold() { return spaces[rnd(2)].s.evictCold(1 + rnd(20)); },
    place() { const b = 1 + rnd(rnd(3) ? 9000 : 300000); let at; try { at = run.place(b); } catch (e) { return e.message.slice(0, 40); } new Uint8Array(run.memory.buffer).fill(0xee, at, at + b); placed.push(at); return [b, at]; },
    give() { if (!placed.length) return; const at = placed.splice(rnd(placed.length), 1)[0]; run.give(at); return at; } };
  const deck = ['put', 'put', 'put', 'put', 'drop', 'drop', 'read', 'read', 'map', 'map', 'map', 'unmap', 'unmap', 'touch', 'touch', 'settle', 'whole', 'sweep', 'sweep', 'cold', 'place', 'give'];
  try { for (; step < STEPS; step++) { const k = deck[rnd(deck.length)]; let a; try { a = act[k](); } catch (e) { log.push([k, e.message]); throw e; } counts[k] = (counts[k] ?? 0) + 1; log.push([k, a]); if (step % 50 === 0) await new Promise(s => setImmediate(s)); check(); }
    const g = keeper.figures(); console.log('seed', seed, 'whole;', bodies.size, 'bodies, moved', g.moved, 'cooled', g.cooled, 'recalled', g.recalled, 'free', run.pages.free(), 'state', spaces[0].s.figures().strayed ?? '');
  } catch (e) { console.log('SEED', seed, 'step', step, e.stack.split('\n').slice(0, 7).join(' | ').slice(0, 900)); console.log(log.slice(-5).map(x => JSON.stringify(x)).join('\n')); }
  try { await keeper.close(); run.close(); } catch (e) { console.log('close', e.message.slice(0, 100)); }
}
