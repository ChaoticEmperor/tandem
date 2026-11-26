#!/usr/bin/env node
// Grade a sprite against a brief from briefs.json: node bench/grade.js <brief> <sprite-id> [--json]
// Mechanical checks only (size, colours, outline, strays, holes, frames, seams). It cannot judge
// taste; pair it with a person's look, or a side-by-side with tandem_compare.
const fs = require('fs');
const path = require('path');
const { lint } = require('../lib/check');

const BASE = (process.env.TANDEM_URL || 'http://localhost:7480').replace(/\/$/, '');
const [briefName, sprite] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const asJson = process.argv.includes('--json');
const briefs = JSON.parse(fs.readFileSync(path.join(__dirname, 'briefs.json'), 'utf8'));
const brief = briefs[briefName];
if (!brief || !sprite) { console.error(`usage: grade.js <${Object.keys(briefs).join('|')}> <sprite-id>`); process.exit(2); }

const EMPTY = -1;
function flatten(doc, frame) {
  const out = new Array(doc.width * doc.height).fill(EMPTY);
  for (const l of doc.layers) { if (!l.visible || l.draft) continue; const c = frame.cels[l.id]; if (!c) continue; for (let i = 0; i < out.length; i++) if (c[i] !== EMPTY) out[i] = c[i]; }
  return out;
}
const box = (s, W, H) => { let x0 = W, y0 = H, x1 = -1, y1 = -1; s.forEach((v, i) => { if (v === EMPTY) return; const x = i % W, y = Math.floor(i / W); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }); return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }; };
const lumOf = h => { const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

(async () => {
  const r = await fetch(`${BASE}/api/d/${encodeURIComponent(sprite)}/canvas`).catch(() => null);
  if (!r || !r.ok) { console.error(`No sprite "${sprite}" at ${BASE}.`); process.exit(2); }
  const doc = await r.json(), W = doc.width, H = doc.height, c = brief.checks, results = [];
  const check = (name, pass, detail) => results.push({ name, pass: !!pass, detail });
  const frames = doc.frames.map(f => flatten(doc, f));
  const lints = frames.map(s => lint(s, W, H, doc.palette));
  const used = new Set(frames.flat().filter(v => v !== EMPTY));

  check('canvas size', W === brief.size[0] && H === brief.size[1], `${W}×${H}, brief ${brief.size.join('×')}`);
  if (c.maxColours) check('colours', used.size <= c.maxColours, `${used.size} used, at most ${c.maxColours}`);
  if (c.frames) check('frames', doc.frames.length === c.frames, `${doc.frames.length}, brief ${c.frames}`);
  if (c.outlined) check('dark outline', lints.every(l => l.outlined), lints.map(l => l.outlined ? 'yes' : 'no').join(' '));
  const sum = k => lints.reduce((n, l) => n + (l.counts[k] || 0), 0);
  if (c.maxStrays !== undefined) check('stray pixels', sum('stray') <= c.maxStrays, `${sum('stray')}, at most ${c.maxStrays}`);
  if (c.maxHoles !== undefined) check('holes', sum('hole') <= c.maxHoles, `${sum('hole')}, at most ${c.maxHoles}`);
  if (c.maxDoubles !== undefined) check('doubled corners', sum('double') <= c.maxDoubles, `${sum('double')}, at most ${c.maxDoubles}`);
  const b0 = box(frames[0], W, H);
  if (c.heightRange) check('figure height', b0 && b0.h >= c.heightRange[0] && b0.h <= c.heightRange[1], b0 ? `${b0.h} px, brief ${c.heightRange.join('–')}` : 'empty');
  if (c.minFill) { const f = b0 ? frames[0].filter(v => v !== EMPTY).length / (b0.w * b0.h) : 0; check('solid figure', f >= c.minFill, `${Math.round(f * 100)}% of its box painted, at least ${Math.round(c.minFill * 100)}%`); }
  if (c.full) check('every pixel filled', frames.every(s => s.every(v => v !== EMPTY)), `${frames[0].filter(v => v === EMPTY).length} empty pixels`);
  if (c.heightWobble !== undefined) {
    const tops = frames.map(s => (box(s, W, H) || { y: 0 }).y), wob = Math.max(...tops) - Math.min(...tops);
    check('steady head height', wob <= c.heightWobble, `top moves ${wob} px across frames, at most ${c.heightWobble}`);
  }
  if (c.changeRange) {
    const ch = frames.map((s, i) => { const n = frames[(i + 1) % frames.length]; const fig = s.filter(v => v !== EMPTY).length || 1; return s.filter((v, k) => v !== n[k]).length / fig; });
    const bad = ch.filter(x => x < c.changeRange[0] || x > c.changeRange[1]).length;
    check('motion between frames', bad === 0, `change per step ${ch.map(x => Math.round(x * 100) + '%').join(' ')}; ${c.changeRange.map(x => x * 100 + '%').join('–')} wanted`);
  }
  if (c.seamless) {
    // how often neighbouring columns/rows differ sharply inside the tile, against across its wrap seam
    const s = frames[0], L = i => (s[i] === EMPTY ? 0 : lumOf(doc.palette[s[i]]));
    let inner = 0, innerN = 0, seam = 0, seamN = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const d = Math.abs(L(y * W + x) - L(y * W + ((x + 1) % W))) > 0.15, e = Math.abs(L(y * W + x) - L(((y + 1) % H) * W + x)) > 0.15;
      if (x === W - 1) { seam += d; seamN++; } else { inner += d; innerN++; }
      if (y === H - 1) { seam += e; seamN++; } else { inner += e; innerN++; }
    }
    const ir = inner / innerN, sr = seam / seamN;
    check('seamless edges', sr <= ir * 1.5 + 0.05, `sharp changes across the wrap ${Math.round(sr * 100)}%, inside ${Math.round(ir * 100)}%`);
  }
  const passed = results.filter(x => x.pass).length;
  const report = { brief: briefName, sprite, score: `${passed}/${results.length}`, results };
  if (asJson) return console.log(JSON.stringify(report, null, 1));
  console.log(`${brief.title}: ${sprite}  ${report.score}`);
  for (const x of results) console.log(`  ${x.pass ? 'pass' : 'FAIL'}  ${x.name.padEnd(22)} ${x.detail}`);
  process.exitCode = passed === results.length ? 0 : 1;
})();
