// Colour ramps, palette audit and swaps, ordered dither, timing in ticks, and engine export.
// Unit tests for lib/colour.js and lib/export.js, then the API on a fresh server.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const colour = require('../lib/colour');
const exp = require('../lib/export');
const { decodePng } = require('../lib/check');

// ---------- lib/colour ----------
test('sRGB -> OKLCH -> sRGB round-trips every channel value', () => {
  for (const hex of ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#3a6ea5', '#e8618c', '#f2c14e', '#14201c']) {
    assert.equal(colour.oklchToHex(...colour.hexToOklch(hex)), hex);
  }
  assert.ok(Math.abs(colour.hexToOklch('#ffffff')[0] - 1) < 1e-6);
});

test('out-of-gamut colours lose chroma, keeping lightness and hue', () => {
  const hex = colour.oklchToHex(0.7, 0.4, 145); // far beyond sRGB green
  const [L, C, h] = colour.hexToOklch(hex);
  assert.ok(Math.abs(L - 0.7) < 0.01, `lightness kept (${L})`);
  assert.ok(Math.abs(h - 145) < 3, `hue kept (${h})`);
  assert.ok(C < 0.4 && C > 0.1, `chroma lowered to fit (${C})`);
});

test('a ramp has even lightness steps and keeps the base exactly', () => {
  const r = colour.ramp('#3a6ea5', { steps: 5, hueShift: 20 });
  assert.equal(r.colors.length, 5);
  assert.equal(r.colors[r.baseIndex], '#3a6ea5');
  const Ls = r.colors.map(h => colour.hexToOklch(h)[0]);
  const steps = Ls.slice(1).map((L, i) => L - Ls[i]);
  for (const d of steps) assert.ok(Math.abs(d - steps[0]) < 0.01, `even steps ${steps}`);
  // shadows cooler (toward blue 265), highlights warmer (away from blue)
  const hues = r.colors.map(h => colour.hexToOklch(h)[2]);
  assert.ok(hues[0] > hues[r.baseIndex], 'darkest leans to blue');
  assert.ok(hues[4] < hues[r.baseIndex], 'lightest leans away from blue');
});

test('a ramp with a lightness range spans it exactly; flat chroma holds chroma where it fits', () => {
  const r = colour.ramp('#e8618c', { steps: 4, lightness: [20, 80], chroma: 'flat' });
  const Ls = r.steps.map(s => s.L);
  assert.ok(Math.abs(Ls[0] - 0.2) < 0.01 && Math.abs(Ls[3] - 0.8) < 0.01, `range ${Ls}`);
  assert.equal(r.exactBase, false);
  assert.throws(() => colour.ramp('#fff', { steps: 1 }), /steps/);
  assert.throws(() => colour.ramp('#ffffff', { chroma: 'wild' }), /chroma/);
});

test('a grey ramp gets tinted ends when hue shift is on', () => {
  const r = colour.ramp('#808080', { steps: 3, hueShift: 20 });
  assert.ok(colour.hexToOklch(r.colors[0])[1] > 0.01, 'dark end tinted');
  assert.equal(r.colors[1], '#808080');
});

test('the audit finds ramps in palette order and flags uneven steps with fixes', () => {
  const even = colour.ramp('#3a6ea5', { steps: 5 }).colors;
  const a = colour.audit(['#ff0000', ...even]);
  assert.equal(a.colours.length, 6);
  const blue = a.ramps.find(r => r.slots.includes(3));
  assert.deepEqual(blue.slots, [1, 2, 3, 4, 5]);
  assert.equal(blue.even, true);
  const b = colour.audit(['#202040', '#304080', '#3a6ea5', '#c0d0f0']);
  assert.equal(b.ramps[0].even, false);
  assert.ok(b.ramps[0].fixes.length >= 1);
  assert.equal(b.uneven, 1);
  // explicit ramps
  const c = colour.audit(['#000000', '#808080', '#ffffff'], [[0, 1, 2]]);
  assert.equal(c.source, 'given');
  assert.throws(() => colour.audit(['#000000'], [[0, 5]]), /slot 5/);
});

test('Bayer matrices hold every threshold once, and level n² covers everything', () => {
  for (const n of [2, 4, 8]) {
    const m = colour.bayer(n), flat = m.flat().sort((p, q) => p - q);
    assert.deepEqual(flat, Array.from({ length: n * n }, (_, i) => i));
    let on = 0;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) on += colour.ditherOn(m, x, y, n * n / 4);
    assert.equal(on, n * n / 4, 'a quarter level lights a quarter of the cells');
  }
  assert.throws(() => colour.matrix(3), /2, 4 or 8/);
});

// ---------- lib/export ----------
test('ticks: whole 60 Hz ticks, ms that land on a tick, and null otherwise', () => {
  assert.equal(exp.ticksOf({ duration: 83, ticks: 5 }), 5);
  assert.equal(exp.ticksOf({ duration: 100 }), 6);
  assert.equal(exp.ticksOf({ duration: 150 }), 9);
  assert.equal(exp.ticksOf({ duration: 90 }), null);
  assert.equal(exp.msOfTicks(4), 67);
});

test('loop modes: guessed from the name, set explicitly, warned against the rule', () => {
  assert.equal(exp.loopOf({ name: 'Hero attack' }).loop, 'once');
  assert.equal(exp.loopOf({ name: 'hero_death' }).loop, 'once');
  assert.equal(exp.loopOf({ name: 'Hero idle' }).loop, 'loop');
  assert.equal(exp.loopOf({ name: 'Hero idle', loop: 'pingpong' }).loopSource, 'set');
  assert.match(exp.loopWarning('Hero walk', 'pingpong'), /loop/);
  assert.match(exp.loopWarning('Hero hurt', 'loop'), /once/);
  assert.equal(exp.loopWarning('Hero idle', 'pingpong'), null);
  assert.deepEqual(exp.playOrder(4, 'pingpong'), [0, 1, 2, 3, 2, 1]);
  assert.deepEqual(exp.playOrder(3, 'once'), [0, 1, 2]);
});

test('sheet layout puts each frame rect inside its extrusion and padding', () => {
  const L = exp.sheetLayout(4, 3, 3, { scale: 2, columns: 2, pad: 1, extrude: 2 });
  assert.deepEqual([L.W, L.H], [1 + 2 * (8 + 4 + 1), 1 + 2 * (6 + 4 + 1)]);
  assert.deepEqual(L.rect(0), { x: 3, y: 3, w: 8, h: 6 });
  assert.deepEqual(L.rect(1), { x: 16, y: 3, w: 8, h: 6 });
  assert.deepEqual(L.rect(2), { x: 3, y: 14, w: 8, h: 6 });
  assert.equal(exp.previewScale(32, 32), 16);
  assert.equal(exp.previewScale(48, 16), 32);
  const url = new URL('http://x/?scale=1.5');
  assert.throws(() => exp.sheetOptions(url, 2), /whole number/);
});

// ---------- the API ----------
let proc, base, dataDir;
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-colour-'));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', '0', '--data', dataDir, '--size', '8x4'], { stdio: ['ignore', 'pipe', 'inherit'] });
  base = await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { const m = /http:\/\/[\d.]+:(\d+)/.exec(String(d)); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.on('exit', c => reject(new Error('server exited ' + c)));
  });
});
after(async () => { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body) => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'test', ...body }) });
  return { status: r.status, body: await r.json() };
};
const get = async route => (await fetch(base + route)).json();
const raw = async route => { const r = await fetch(base + route); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') }; };
const sprite = async (name, w, h, palette) => (await post('/api/docs', { name, width: w, height: h, palette })).body.id;

test('POST palette ramp previews without changing anything, and inserts around the base', async () => {
  const id = await sprite('Ramp test', 4, 4, ['#000000', '#3a6ea5', '#ffffff']);
  const v0 = (await get(`/api/d/${id}/canvas`)).version;
  const p = await post(`/api/d/${id}/palette`, { ramp: { base: 1, steps: 5, hueShift: 20 } });
  assert.equal(p.status, 200);
  assert.equal(p.body.ramp.colors.length, 5);
  assert.equal(p.body.palette.length, 3, 'a preview adds nothing');
  assert.equal((await get(`/api/d/${id}/canvas`)).version, v0, 'a preview is not an edit');
  await post(`/api/d/${id}/pixels`, { pixels: [[0, 0, 1]] });
  const r = await post(`/api/d/${id}/palette`, { ramp: { base: 1, steps: 5, hueShift: 20, insert: true } });
  assert.equal(r.body.palette.length, 7);
  assert.deepEqual(r.body.ramp.slots, [1, 2, 3, 4, 5], 'darks before the base, lights after, in order');
  const s = await get(`/api/d/${id}/canvas`);
  assert.equal(s.rows[0][0], '#3a6ea5', 'pixels keep their colour as slots shift');
  assert.equal((await post(`/api/d/${id}/palette`, { ramp: { base: 9 } })).status, 400);
});

test('GET palette audits colours in OKLCH and ramps for even steps', async () => {
  const id = await sprite('Audit test', 4, 4, ['#202040', '#304080', '#3a6ea5', '#c0d0f0', '#ff0000']);
  const a = await get(`/api/d/${id}/palette`);
  assert.equal(a.colours.length, 5);
  assert.ok('L' in a.colours[0] && 'C' in a.colours[0] && 'h' in a.colours[0]);
  assert.equal(a.ramps[0].even, false);
  const given = await get(`/api/d/${id}/palette?ramps=0-2`);
  assert.deepEqual(given.ramps[0].slots, [0, 1, 2]);
});

test('palette swap recolours in place (undoable) or makes a copy; variant makes a recoloured copy', async () => {
  const id = await sprite('Knight', 2, 1, ['#000000', '#aa0000']);
  await post(`/api/d/${id}/pixels`, { pixels: [[0, 0, 0], [1, 0, 1]] });
  const sw = await post(`/api/d/${id}/palette`, { swap: { from: [1], to: ['#0000aa'] } });
  assert.equal(sw.body.swapped, 1);
  assert.equal((await get(`/api/d/${id}/canvas`)).rows[0][1], '#0000aa');
  await post(`/api/d/${id}/undo`, {});
  assert.equal((await get(`/api/d/${id}/canvas`)).rows[0][1], '#aa0000', 'one undo puts it back');

  const cp = await post(`/api/d/${id}/palette`, { swap: { from: [1], to: ['#00aa00'], copy: 'Knight green' } });
  assert.equal(cp.body.id, 'knight-green');
  assert.equal((await get('/api/d/knight-green/canvas')).rows[0][1], '#00aa00');
  assert.equal((await get(`/api/d/${id}/canvas`)).rows[0][1], '#aa0000', 'the original is untouched');

  const v = await post(`/api/d/${id}/variant`, { name: 'Knight gold', map: { '#aa0000': '#f2c14e', 0: '#222222' } });
  assert.equal(v.body.swapped, 2);
  assert.deepEqual((await get(`/api/d/${v.body.id}/canvas`)).rows[0], ['#222222', '#f2c14e']);
  assert.equal((await post(`/api/d/${id}/variant`, { name: 'x', map: { '#123456': '#000' } })).status, 400);
  assert.equal((await post(`/api/d/${id}/palette`, { swap: { from: [1], to: [] } })).status, 400);
});

test('fill with dither lays an ordered Bayer pattern over the region', async () => {
  const id = await sprite('Dither', 8, 4, ['#000000', '#ffffff']);
  const r = await post(`/api/d/${id}/fill`, { x: 0, y: 0, dither: { a: 0, b: 1, level: 4, matrix: 4 } });
  assert.equal(r.body.changed, 32);
  const rows = (await get(`/api/d/${id}/canvas`)).rows;
  const white = rows.flat().filter(c => c === '#ffffff').length;
  assert.equal(white, 8, 'level 4 of 16 = a quarter');
  assert.equal(rows[0][0], '#ffffff'); // threshold 0 at the origin
  assert.equal((await post(`/api/d/${id}/fill`, { x: 0, y: 0, dither: { a: 0, b: 1, level: 17 } })).status, 400);
  assert.equal((await post(`/api/d/${id}/fill`, { x: 0, y: 0, dither: { a: 0 } })).status, 400);
});

test('gradient dithers between colours across a box, and only over painted pixels when asked', async () => {
  const id = await sprite('Gradient', 16, 2, ['#000000', '#ffffff', '#ff0000']);
  await post(`/api/d/${id}/gradient`, { x: 0, y: 0, w: 16, h: 2, a: 0, b: 1, direction: 'right' });
  const rows = (await get(`/api/d/${id}/canvas`)).rows;
  assert.equal(rows[0][0], '#000000'); assert.equal(rows[1][0], '#000000');
  assert.equal(rows[0][15], '#ffffff'); assert.equal(rows[1][15], '#ffffff');
  const whites = x => rows.filter(r => r[x] === '#ffffff').length;
  assert.ok(whites(4) <= whites(12), 'more of b further along');
  // three colours, only over painted pixels
  const id2 = await sprite('Gradient 2', 4, 6, ['#000000', '#ffffff', '#ff0000']);
  await post(`/api/d/${id2}/rect`, { x: 0, y: 0, w: 2, h: 6, color: 0 });
  await post(`/api/d/${id2}/gradient`, { x: 0, y: 0, w: 4, h: 6, colors: [0, 2, 1], only: 'painted' });
  const r2 = (await get(`/api/d/${id2}/canvas`)).rows;
  assert.equal(r2[0][3], null, 'empty pixels stay empty');
  assert.equal(r2[5][0], '#ffffff');
  assert.ok(r2.flat().includes('#ff0000'), 'the middle colour appears');
  assert.equal((await post(`/api/d/${id2}/gradient`, { x: 0, y: 0, w: 4, h: 6, a: 0 })).status, 400);
  assert.equal((await post(`/api/d/${id2}/batch`, { ops: [{ op: 'gradient', x: 0, y: 0, w: 2, h: 2, a: 0, b: 1 }] })).status, 200, 'works in a batch');
});

test('frames take ticks; canvas and sheet.json report them; loop is set in settings', async () => {
  const id = await sprite('Hero walk', 2, 2, ['#000000']);
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  const t = await post(`/api/d/${id}/frames`, { set: { index: 0, ticks: 5 } });
  assert.deepEqual(t.body.frames.map(f => [f.duration, f.ticks]), [[83, 5], [150, 9]]);
  assert.equal((await post(`/api/d/${id}/frames`, { set: { index: 0, ticks: 2.5 } })).status, 400);
  const c = await get(`/api/d/${id}/canvas`);
  assert.equal(c.frames[0].ticks, 5);
  assert.equal(c.loop, 'loop');
  const w = await post(`/api/d/${id}/settings`, { loop: 'pingpong' });
  assert.match(w.body.warning, /legs/);
  assert.equal((await post(`/api/d/${id}/settings`, { loop: 'bounce' })).status, 400);
  await post(`/api/d/${id}/settings`, { loop: 'once' });
  const j = await get(`/api/d/${id}/sheet.json`);
  assert.equal(j.frames[0].ticks, 5);
  assert.equal(j.meta.loop, 'once');
  assert.deepEqual(j.meta.frameTags[0], { name: 'Hero walk', from: 0, to: 1, direction: 'forward', repeat: '1' });
  await post(`/api/d/${id}/frames`, { set: { index: 1, duration: 90 } });
  assert.match((await get(`/api/d/${id}/sheet.json`)).meta.timing, /tick/);
});

test('sheet.png extrudes border pixels outward, pads, and refuses fractional scale', async () => {
  const id = await sprite('Sheet', 2, 2, ['#ff0000', '#0000ff']);
  await post(`/api/d/${id}/rows`, { rows: ['ab', 'ba'] });
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  const { buf } = await raw(`/api/d/${id}/sheet.png?scale=2&pad=1&extrude=1`);
  const img = decodePng(buf);
  assert.deepEqual([img.width, img.height], [1 + 2 * (4 + 2 + 1), 1 + 6 + 1]);
  const px = (x, y) => '#' + [0, 1, 2].map(k => img.rgba[(y * img.width + x) * 4 + k].toString(16).padStart(2, '0')).join('') + (img.rgba[(y * img.width + x) * 4 + 3] ? '' : '/clear');
  assert.equal(px(0, 0).endsWith('/clear'), true, 'the outer pad is empty');
  assert.equal(px(1, 1), '#ff0000', 'extrusion corner repeats the corner pixel');
  assert.equal(px(2, 1), '#ff0000', 'extrusion above the top row');
  assert.equal(px(1, 6), '#0000ff', 'extrusion left of the bottom-left pixel');
  assert.equal(px(2, 2), '#ff0000', 'the frame itself starts inside the extrusion');
  const j = await get(`/api/d/${id}/sheet.json?scale=2&pad=1&extrude=1`);
  assert.deepEqual(j.frames[1].frame, { x: 9, y: 2, w: 4, h: 4 });
  assert.deepEqual([j.meta.pad, j.meta.extrude], [1, 1]);
  for (const q of ['scale=1.5', 'scale=0', 'extrude=-1', 'pad=x']) assert.equal((await raw(`/api/d/${id}/sheet.png?${q}`)).status, 400, q);
  assert.equal((await raw(`/api/d/${id}/anim.gif?scale=2.5`)).status, 400);
});

test('godot.tres describes regions inside the extrusion, ticks as durations and the loop mode', async () => {
  const id = await sprite('Slime idle', 4, 4, ['#00ff00']);
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  await post(`/api/d/${id}/frames`, { set: { index: 1, ticks: 12 } });
  await post(`/api/d/${id}/settings`, { loop: 'pingpong' });
  const r = await raw(`/api/d/${id}/godot.tres?extrude=1&pad=2&texture=res://art/slime.png`);
  const t = r.buf.toString();
  assert.match(t, /^\[gd_resource type="SpriteFrames" load_steps=5 format=3\]/);
  assert.match(t, /path="res:\/\/art\/slime.png"/);
  assert.match(t, /region = Rect2\(3, 3, 4, 4\)/);
  assert.match(t, /region = Rect2\(11, 3, 4, 4\)/);
  assert.equal((t.match(/filter_clip = true/g) || []).length, 3);
  assert.equal((t.match(/"texture": SubResource/g) || []).length, 4, 'pingpong spelled out: 0 1 2 1');
  assert.match(t, /"duration": 12\.0/);
  assert.match(t, /"speed": 60\.0/);
  assert.match(t, /"loop": true/);
  assert.match(t, /"name": &"slime_idle"/);
  assert.equal((await raw(`/api/d/${id}/godot.tres?texture=../x.png`)).status, 400);
});

test('preview.png is a whole-number upscale at least 512 px a side', async () => {
  const id = await sprite('Preview', 24, 16, ['#ff0000']);
  const r = await raw(`/api/d/${id}/preview.png`);
  const img = decodePng(r.buf);
  assert.deepEqual([img.width, img.height], [24 * 32, 16 * 32]);
  const s = decodePng((await raw(`/api/d/${id}/preview.png?min=64`)).buf);
  assert.deepEqual([s.width, s.height], [24 * 4, 16 * 4]);
});
