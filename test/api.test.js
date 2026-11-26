// API tests: run with `node --test`. Each run starts a fresh server on a free port with a temp data folder.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let proc, base, dataDir;
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-test-'));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', '0', '--data', dataDir, '--size', '8x4'], { stdio: ['ignore', 'pipe', 'inherit'] });
  base = await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { const m = /http:\/\/[\d.]+:(\d+)/.exec(String(d)); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.on('exit', c => reject(new Error('server exited ' + c)));
  });
});
after(() => { proc.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body) => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'test', ...body }) });
  return { status: r.status, body: await r.json() };
};
const get = async route => (await fetch(base + route)).json();
const text = async route => (await fetch(base + route)).text();

test('starts with one sprite of the requested size', async () => {
  const docs = await get('/api/docs');
  assert.equal(docs.length, 1);
  assert.deepEqual([docs[0].id, docs[0].width, docs[0].height], ['main', 8, 4]);
});

test('paints with a hex colour and stores it as a palette slot', async () => {
  const r = await post('/api/d/main/pixels', { pixels: [[0, 0, '#ff0000'], [1, 0, '#ff0000']] });
  assert.equal(r.body.changed, 2);
  const s = await get('/api/d/main/canvas');
  const slot = s.palette.indexOf('#ff0000');
  assert.ok(slot >= 0, 'new colour joins the palette');
  assert.equal(s.pixels[0], slot);
  assert.equal(s.rows[0][1], '#ff0000');
});

test('changing a palette slot recolours every pixel that uses it', async () => {
  const s = await get('/api/d/main/canvas');
  const slot = s.palette.indexOf('#ff0000');
  await post('/api/d/main/palette', { set: { index: slot, color: '#00ff00' } });
  const t = await get('/api/d/main/canvas');
  assert.equal(t.rows[0][0], '#00ff00');
  assert.equal(t.rows[0][1], '#00ff00');
});

test('a locked palette snaps new colours to the nearest slot', async () => {
  await post('/api/d/main/palette', { locked: true });
  const before = (await get('/api/d/main/canvas')).palette.length;
  await post('/api/d/main/pixels', { pixels: [[2, 0, '#01fe02']] });
  const s = await get('/api/d/main/canvas');
  assert.equal(s.palette.length, before, 'no colour added');
  assert.equal(s.rows[0][2], '#00ff00');
  await post('/api/d/main/palette', { locked: false });
});

test('the text view has fixed glyphs and rulers, and rows round-trip without a legend', async () => {
  const t = await text('/api/d/main/canvas.txt');
  assert.match(t, /^ +0\n/m, 'tens ruler');
  assert.match(t, /^ +01234567$/m, 'ones ruler');
  const plain = await text('/api/d/main/canvas.txt?rulers=0');
  const rows = plain.split('\n\n')[1].trim().split('\n');
  assert.equal(rows.length, 4);
  await post('/api/d/main/canvas', { width: 8, height: 4 }); // clear
  const r = await post('/api/d/main/rows', { rows });
  assert.ok(r.body.changed >= 3);
  const again = (await text('/api/d/main/canvas.txt?rulers=0')).split('\n\n')[1].trim().split('\n');
  assert.deepEqual(again, rows);
});

test('rows with unknown characters are refused and paint nothing', async () => {
  const v = (await get('/api/d/main/canvas')).version;
  const r = await post('/api/d/main/rows', { rows: ['a§'] });
  assert.equal(r.status, 400);
  assert.equal((await get('/api/d/main/canvas')).version, v);
});

test('sprites: create, paint separately, rename, delete to trash', async () => {
  const c = await post('/api/docs', { name: 'Hero Walk', width: 4, height: 4 });
  assert.equal(c.body.id, 'hero-walk');
  await post('/api/d/hero-walk/rect', { x: 0, y: 0, w: 2, h: 2, color: '#123456' });
  assert.equal((await get('/api/d/hero-walk/canvas')).rows[1][1], '#123456');
  assert.notEqual((await get('/api/d/main/canvas')).rows[1][1], '#123456', 'other sprite untouched');
  await post('/api/docs/rename', { id: 'hero-walk', name: 'Hero' });
  assert.ok((await get('/api/docs')).some(d => d.name === 'Hero'));
  await post('/api/docs/delete', { id: 'hero-walk' });
  assert.ok(!(await get('/api/docs')).some(d => d.id === 'hero-walk'));
  assert.ok(fs.readdirSync(path.join(dataDir, 'trash')).some(f => f.startsWith('hero-walk-')));
});

test('removing a slot clears its pixels and renumbers the rest', async () => {
  await post('/api/d/main/canvas', { width: 8, height: 4 });
  await post('/api/d/main/palette', { colors: ['#000000', '#ffffff', '#ff0000'] });
  await post('/api/d/main/pixels', { pixels: [[0, 0, 1], [1, 0, 2]] });
  await post('/api/d/main/palette', { remove: 1 });
  const s = await get('/api/d/main/canvas');
  assert.deepEqual(s.palette, ['#000000', '#ff0000']);
  assert.equal(s.pixels[0], -1);
  assert.equal(s.rows[0][1], '#ff0000');
});

test('undo only undoes your own last edit', async () => {
  await post('/api/d/main/pixels', { pixels: [[5, 3, '#000000']], author: 'a' });
  await post('/api/d/main/pixels', { pixels: [[6, 3, '#000000']], author: 'b' });
  await post('/api/d/main/undo', { author: 'a' });
  const s = await get('/api/d/main/canvas');
  assert.equal(s.rows[3][5], null);
  assert.equal(s.rows[3][6], '#000000');
});

test('short routes still reach the default sprite', async () => {
  assert.equal((await get('/api/canvas')).id, 'main');
});

test('references refuse paths and odd file types', async () => {
  const r = await fetch(base + '/api/refs?name=../../x.sh', { method: 'POST', body: 'x' });
  assert.equal(r.status, 400);
});
