const { createBuddy, buddyBytes, GRAIN } = await import(process.argv[2] + '/src/buddy.js');
const P = 65536; let ops = 0;
for (let seed = 1; seed <= +process.argv[3]; seed++) {
  let r = seed * 7919; const rnd = n => { r = Math.imul(r, 1103515245) + 12345 | 0; return (r >>> 8) % n; };
  const mem = new SharedArrayBuffer(4 << 20); let at = 0;
  let size = rnd(2) ? 4 << 20 : 512 << 10, b = createBuddy(size, { memory: mem, at, fresh: true });
  const bodies = new Map(), away = new Set(); const log = [];
  const check = () => {
    b.end(); let used = 0; for (const [o, l] of bodies) { if (!b.holds(o) || b.lengthOf(o) !== Math.ceil(l / GRAIN) * GRAIN) throw Error('body lost ' + o); used += b.lengthOf(o); }
    if (used !== b.used()) throw Error('used'); for (const p of away) if (!b.away(p)) throw Error('away lost');
    const free = b.freeSpans(GRAIN, size); if (free + used + away.size * P !== size) throw Error(`sum ${free}+${used}+${away.size}p != ${size}`);
    const s = [...bodies].map(x => x[0]).sort((a, c) => a - c); for (let i = 1; i < s.length; i++) if (s[i - 1] + b.lengthOf(s[i - 1]) > s[i]) throw Error('overlap'); };
  try { for (let k = 0; k < 1500; k++) { ops++;
    const len = rnd(3) ? 1 + rnd(40000) : 1 + rnd(700000), below = rnd(2) ? size : (1 + rnd(size / P)) * P, k2 = rnd(12); let o;
    if (k2 < 3) { o = b.place(len, below, 1); log.push(['place', len, below, o]); if (o >= 0) bodies.set(o, len); }
    else if (k2 < 6 && bodies.size) { const ks = [...bodies.keys()]; o = ks[rnd(ks.length)]; log.push(['give', o]); b.give(o, bodies.get(o)); bodies.delete(o); }
    else if (k2 === 6) { if (b.freeSpans(P, below) > 0) { o = b.withdraw(P, below); log.push(['withdraw', o]); if (o < 0) throw Error('no span'); away.add(o); } }
    else if (k2 === 7) { o = rnd(size / P) * P; if (!b.away(o) && b.withdrawAt(o, P)) { log.push(['wAt', o]); away.add(o); } }
    else if (k2 === 8 && away.size) { const ks = [...away]; o = ks[rnd(ks.length)]; log.push(['restore', o]); b.restore(o); away.delete(o); }
    else if (k2 === 9 && bodies.size) { const ks = [...bodies.keys()]; o = ks[rnd(ks.length)]; const l = bodies.get(o), n = l + rnd(l + 1); log.push(['grow', o, n]); if (b.grow(o, n, size) && Math.ceil(n / GRAIN) > Math.ceil(l / GRAIN)) bodies.set(o, l + (Math.ceil(n / GRAIN) - Math.ceil(l / GRAIN)) * GRAIN); }
    else if (k2 === 10) { const e = rnd(size / P) * P; o = b.placeInHole(len, P, below, e, e + P); log.push(['hole', len, o]); if (o >= 0) bodies.set(o, len); }
    else if (k2 === 11 && size < 4 << 20 && !rnd(20)) { const to = (at + buddyBytes(size) + 65535) & -65536; b = b.grown(size * 2, { memory: mem, at: to }); at = to; size *= 2; log.push(['grown', size]); }
    for (let q = 0; q < 2; q++) { const p = rnd(size / P) * P; b.ownersWithin(p, P); }
    check(); } } catch (e) { console.log('seed', seed, 'step', log.length, e.message.slice(0, 300), JSON.stringify(log.slice(-6))); process.exit(1); }
}
console.log(process.argv[2].slice(-4), 'whole after each of', ops, 'steps');
