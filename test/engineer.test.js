// Craft checks (lib/engineer.js): each check trips on a small synthetic sprite and stays quiet on
// a clean one. Run with `node --test`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../lib/engineer');

// Build palette slots from rows of letters; '.' is empty, each letter maps to a palette slot.
function sprite(rows, letters) {
  const H = rows.length, W = rows[0].length, slots = [];
  for (const r of rows) for (const ch of r) slots.push(ch === '.' ? -1 : letters.indexOf(ch));
  return { slots, W, H };
}
const kinds = r => r.issues.map(i => i.kind);
const lint = (rows, letters, palette, opts) => { const s = sprite(rows, letters); return E.lint(s.slots, s.W, s.H, palette, opts); };

// The CC0 slime (an exact copy of a professional pack): nothing at warn level may fire on it.
const SLIME = { rows: [
  '.....bbbbbb.....',
  '...bbddddddbb...',
  '...bdccccccdb...',
  '..bdcdccccccdb..',
  '..bdaccccccadb..',
  '..bdabbeebbadb..',
  '..acabbeebbaca..',
  '..accbbeebbcca..',
  '...aaccccccaa...',
  '.....aaaaaa.....'], letters: 'abcde', palette: ['#32222e', '#017687', '#00c19a', '#6df7b1', '#9c0565'] };

test('a professional sprite raises no craft warnings', () => {
  const r = lint(SLIME.rows, SLIME.letters, SLIME.palette);
  assert.deepEqual(r.issues.filter(i => i.severity === 'warn').map(i => i.kind), []);
});

// Right triangles: the hypotenuse is a staircase.
const triangle = widths => widths.map(w => 'a'.repeat(w).padEnd(16, '.'));
test('jaggy: a 1-3-1 step on a 45° slope is flagged at the step', () => {
  const r = lint(triangle([1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13]), 'a', ['#c08040']);
  const j = r.issues.filter(i => i.kind === 'jaggy');
  assert.equal(j.length, 1);
  assert.deepEqual([j[0].x, j[0].y], [5, 5]);
  assert.match(j[0].steps, /1-3-1/);
});
test('jaggy: an even slope and a regular 2-1-2-1 slope pass', () => {
  assert.ok(!kinds(lint(triangle([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), 'a', ['#c08040'])).includes('jaggy'));
  assert.ok(!kinds(lint(triangle([1, 3, 4, 6, 7, 9, 10, 12, 13, 15, 16]), 'a', ['#c08040'])).includes('jaggy'));
});
test('jaggy: the threshold option can loosen it', () => {
  assert.ok(!kinds(lint(triangle([1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13]), 'a', ['#c08040'], { jaggy: 2 })).includes('jaggy'));
});

// A round blob: outline o, then rings drawn from a depth map.
function blob(shade) { // shade(x, y, depth) -> letter
  const R = 6.5, C = 7, rows = [];
  const inside = (x, y) => (x - C) ** 2 + (y - C) ** 2 <= R * R;
  const depth = (x, y) => { for (let d = 1; d < 8; d++) for (let a = -d; a <= d; a++) for (let b = -d; b <= d; b++) if (Math.abs(a) + Math.abs(b) <= d - 1 && !inside(x + a, y + b)) return d; return 8; };
  for (let y = 0; y < 15; y++) { let r = ''; for (let x = 0; x < 15; x++) r += !inside(x, y) ? '.' : depth(x, y) === 1 ? 'o' : shade(x, y, depth(x, y)); rows.push(r); }
  return rows;
}
const BLOB_PAL = ['#2a1e30', '#5a3a6a', '#8a5a9a', '#c08ad0', '#f0c0f8']; // o, d (dark) .. l (light)
const BLOB_LET = 'odmhl';
const lit = (x, y) => { const s = (14 - x - y) / 14; return s > 0.35 ? 'l' : s > 0.05 ? 'h' : s > -0.3 ? 'm' : 'd'; }; // lit from top-left

test('banding and pillow: concentric shade rings are flagged', () => {
  const rings = blob((x, y, d) => (d === 2 ? 'd' : d === 3 ? 'm' : d === 4 ? 'h' : 'l'));
  const r = lint(rings, BLOB_LET, BLOB_PAL);
  assert.ok(kinds(r).includes('banding'), JSON.stringify(r.counts));
  assert.ok(kinds(r).includes('pillow'), JSON.stringify(r.counts));
});
test('banding and pillow: shading lit from one side passes and reports the light', () => {
  const r = lint(blob(lit), BLOB_LET, BLOB_PAL);
  assert.ok(!kinds(r).includes('banding') && !kinds(r).includes('pillow'), JSON.stringify(r.counts));
  assert.equal(r.light.from, 'top-left');
});

test('super-pixel: a constant-width diagonal band stepping in lockstep is flagged', () => {
  const rows = [
    'mmmmmmmmmmmm',
    'ddmmmmmmmmmm',
    'hhddmmmmmmmm',
    'hhhhddmmmmmm',
    'hhhhhhddmmmm',
    'hhhhhhhhddmm',
    'hhhhhhhhhhhh'];
  const r = lint(rows, BLOB_LET, BLOB_PAL);
  assert.ok(kinds(r).includes('super-pixel'), JSON.stringify(r.counts));
  const clean = rows.map((row, y) => (y === 3 ? 'hhhhdmmmmmmm' : row)); // vary the band's width
  assert.ok(!kinds(lint(clean, BLOB_LET, BLOB_PAL)).includes('super-pixel'));
});

test('edge-aa: lone blend pixels on the outer corners, and semi-transparent edge pixels', () => {
  const rows = [
    '....g.......',
    '...ooo......',
    '..gommo.....',
    '..ommmmog...',
    '.gommmmmo...',
    '..ommmmmo...',
    '...ooooog...'];
  const r = lint(rows, 'omg', ['#201820', '#a05030', '#b0a8a0']);
  assert.ok(kinds(r).includes('edge-aa'), JSON.stringify(r.counts));
  const soft = lint(['.....', '.oso.', '.omo.', '.ooo.'], 'oms', ['#201820', '#a05030', '#20182080']);
  assert.ok(soft.issues.some(i => i.kind === 'edge-aa' && i.severity === 'warn'));
  assert.ok(!kinds(lint(SLIME.rows, SLIME.letters, SLIME.palette)).includes('edge-aa'));
});

test('ramps: OKLab near-duplicates, uneven steps and pure black', () => {
  const rows = ['abcdx', 'abcdx', 'abcdy'];
  const r = lint(rows, 'abcdxy', ['#402010', '#804020', '#844222', '#f0c090', '#000000', '#7c3e1e']);
  const near = r.issues.filter(i => i.kind === 'near-oklab').map(i => i.slots.join(','));
  assert.ok(near.includes('1,2'), JSON.stringify(near));
  assert.ok(kinds(r).includes('ramp-steps'));
  assert.ok(r.issues.some(i => i.kind === 'pure-black' && i.slot === 4));
  const even = lint(['abcd', 'abcd'], 'abcd', ['#402010', '#7a4424', '#b47048', '#f0a070']);
  assert.ok(!kinds(even).includes('ramp-steps') && !kinds(even).includes('near-oklab'));
});

test('backdrop: a mid-grey shape with no outline vanishes on neutral grey', () => {
  const rows = ['.gggg.', 'gggggg', 'gghhgg', 'gggggg', '.gggg.'];
  const r = lint(rows, 'gh', ['#7a7a7a', '#a0a0a0']);
  assert.ok(r.issues.some(i => i.kind === 'backdrop' && i.backdrop === '#808080'));
  const outlined = ['.oooo.', 'oggggo', 'oghhgo', 'oggggo', '.oooo.'];
  assert.ok(!kinds(lint(outlined, 'gho', ['#7a7a7a', '#a0a0a0', '#1a1420'])).includes('backdrop'));
});

test('checks= keeps only the named kinds when merged with check.js lint', () => {
  const base = { issues: [{ kind: 'near', slots: [1, 2] }, { kind: 'stray' }], counts: { near: 1, stray: 1 } };
  const extra = { issues: [{ kind: 'near-oklab', slots: [1, 2] }, { kind: 'near-oklab', slots: [3, 4] }, { kind: 'jaggy' }], counts: {}, light: null };
  const all = E.merge(base, extra);
  assert.deepEqual(all.issues.map(i => i.kind), ['near', 'stray', 'near-oklab', 'jaggy']); // the 1,2 pair is not reported twice
  assert.deepEqual(E.merge(base, extra, 'jaggy,stray').issues.map(i => i.kind), ['stray', 'jaggy']);
  assert.deepEqual(E.optionsFrom(new URLSearchParams('jaggy=2&deltaE=0.05&other=1')), { jaggy: 2, deltaE: 0.05 });
});

// ---------- animation ----------
const frame = (rows, duration = 100) => ({ ...sprite(rows, 'ab'), duration });
const anim = (frames, opts, layers) => E.animLint(frames.map(f => ({ slots: f.slots, duration: f.duration })), frames[0].W, frames[0].H, ['#302030', '#c06040'], opts, layers);
const BODY = ['......', '.aaaa.', '.abba.', '.abba.', '.a..a.', '.a..a.'];
const UP = ['.aaaa.', '.abba.', '.abba.', '.a..a.', '.a..a.', '......'];

test('ticks: durations off the 60 Hz grid get the nearest whole tick count', () => {
  const r = anim([frame(BODY, 90), frame(BODY.map((s, i) => (i === 2 ? '.abbb.' : s)), 100)]);
  const t = r.issues.filter(i => i.kind === 'ticks');
  assert.equal(t.length, 1);
  assert.deepEqual([t[0].frame, t[0].suggest, t[0].ticks], [0, 83, 5]);
  assert.ok(!kinds(anim([frame(BODY, 150), frame(UP, 67)])).includes('ticks')); // 9 and 4 ticks
});

test('dup-frame: identical consecutive frames suggest a longer hold', () => {
  const r = anim([frame(BODY, 100), frame(BODY, 100), frame(UP, 100)]);
  const d = r.issues.find(i => i.kind === 'dup-frame');
  assert.deepEqual([d.frame, d.of, d.suggest], [1, 0, 200]);
});

test('ground-swim: frames whose lowest body row moves are listed per frame', () => {
  const r = anim([frame(BODY), frame(BODY), frame(UP)]);
  assert.deepEqual(r.ground, [5, 5, 4]);
  const g = r.issues.filter(i => i.kind === 'ground-swim');
  assert.deepEqual(g.map(i => [i.frame, i.row, i.usual]), [[2, 4, 5]]);
  assert.ok(!kinds(anim([frame(BODY), frame(BODY.map((s, i) => (i === 2 ? '.abbb.' : s)))])).includes('ground-swim'));
});

test('flash: a pixel that pops in for one frame is flagged; motion is not', () => {
  const pop = BODY.map((s, i) => (i === 0 ? '.....a' : s));
  const r = anim([frame(BODY), frame(pop), frame(BODY)]);
  const f = r.issues.filter(i => i.kind === 'flash');
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].frame, f[0].x, f[0].y], [1, 5, 0]);
  assert.ok(!kinds(anim([frame(BODY), frame(UP), frame(BODY)])).includes('flash')); // a bob moves whole rows
});

test('light-flip: a frame lit from the other side is flagged', () => {
  const lit2 = (x, y) => lit(14 - x, 14 - y); // turned round: lit from bottom-right
  const s = rows => ({ ...sprite(rows, BLOB_LET), duration: 100 });
  const frames = [s(blob(lit)), s(blob(lit)), s(blob(lit2))];
  const r = E.animLint(frames, 15, 15, BLOB_PAL);
  const f = r.issues.filter(i => i.kind === 'light-flip');
  assert.equal(f.length, 1);
  assert.equal(f[0].frame, 2);
});

test('lint reads "dark" with the OKLab rule compare uses, and dark= is an OKLab L cutoff', () => {
  const check = require('../lib/check');
  // #32222e: OKLab L 0.276, but luma 0.150, which the old luma cutoff of 0.15 called not dark
  const rows = ['.oooo.', 'ommmmo', 'ommmmo', 'ommmmo', '.oooo.'];
  const s = sprite(rows, 'om'), pal = ['#32222e', '#c08040'];
  const r = check.lint(s.slots, s.W, s.H, pal);
  assert.equal(r.outlined, true);
  assert.equal(r.dark.outline, '#32222e');
  assert.equal(check.lint(s.slots, s.W, s.H, pal, { dark: 0.2 }).outlined, false);
});
