// Selection parity for agents: paint calls clipped by a mask, masked selections in presence, and a
// reference crop for compare / diff / palette. Run with `node --test`.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let proc, base, dataDir;
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-select-'));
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
const rows = async id => (await (await fetch(`${base}/api/d/${id}/canvas.txt?rulers=0`)).text()).split('\n').filter(l => l && !l.startsWith('#') && !l.includes('='));
async function sprite(name, w = 8, h = 4) {
  const r = await post('/api/docs', { name, width: w, height: h });
  await post(`/api/d/${r.body.id}/palette`, { colors: ['#222222', '#ff8800'] });
  return r.body.id;
}

test('mask: a list of pixels clips a box to those pixels', async () => {
  const id = await sprite('Mask px');
  const r = await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 8, h: 4, color: 0, mask: [[1, 1], [2, 1], [7, 3]] });
  assert.equal(r.body.changed, 3);
  assert.deepEqual(await rows(id), ['........', '.aa.....', '........', '.......a']);
});

test('mask: rects clip a line; objects work too; parts off the canvas are ignored', async () => {
  const id = await sprite('Mask rect');
  const r = await post(`/api/d/${id}/line`, { x0: 0, y0: 1, x1: 7, y1: 1, color: 1, mask: [[2, 0, 3, 4], { x: 7, y: -5, w: 9, h: 9 }] });
  assert.equal(r.body.changed, 4);
  assert.deepEqual(await rows(id), ['........', '..bbb..b', '........', '........']);
});

test('mask: a fill stays inside the mask, as if its edge were a wall', async () => {
  const id = await sprite('Mask fill');
  // two separate squares of mask; the empty canvas is one region, but the fill starts in the left square
  const r = await post(`/api/d/${id}/fill`, { x: 0, y: 0, color: 0, mask: [[0, 0, 2, 2], [6, 0, 2, 2]] });
  assert.equal(r.body.changed, 4, 'only the square the fill started in');
  assert.deepEqual(await rows(id), ['aa......', 'aa......', '........', '........']);
  // mode all reaches every pixel of that colour, but only inside the mask
  const all = await post(`/api/d/${id}/fill`, { x: 6, y: 0, color: 1, mode: 'all', mask: [[0, 0, 2, 2], [6, 0, 2, 2]] });
  assert.equal(all.body.changed, 4);
  // starting outside the mask paints nothing
  assert.equal((await post(`/api/d/${id}/fill`, { x: 4, y: 3, color: 1, mask: [[0, 0, 1, 1]] })).body.changed, 0);
});

test('mask: rows, pixels and batch ops honour it; an empty mask paints nothing', async () => {
  const id = await sprite('Mask rows');
  const r = await post(`/api/d/${id}/rows`, { x: 0, y: 0, rows: ['aaaa', 'bbbb'], mask: [[0, 0, 2, 2]] });
  assert.equal(r.body.changed, 4);
  assert.deepEqual((await rows(id)).slice(0, 2), ['aa......', 'bb......']);
  const b = await post(`/api/d/${id}/batch`, { ops: [
    { op: 'pixels', pixels: [[5, 3, 0], [6, 3, 0]], mask: [[6, 3]] },
    { op: 'rect', x: 0, y: 3, w: 4, h: 1, color: 1, mask: [] },
  ] });
  assert.deepEqual(b.body.results.map(x => x.changed), [1, 0]);
  assert.equal((await rows(id))[3], '......a.');
});

test('mask and onlyOver combine: a pixel changes only inside the mask and over that colour', async () => {
  const id = await sprite('Mask only');
  await post(`/api/d/${id}/rows`, { rows: ['aaaa....', 'aaaa....'] });
  const r = await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 8, h: 2, color: 1, onlyOver: 0, mask: [[2, 0, 6, 2]] });
  assert.equal(r.body.changed, 4, 'columns 2-3 are both slot 0 and in the mask');
  assert.deepEqual((await rows(id)).slice(0, 2), ['aabb....', 'aabb....']);
  const f = await post(`/api/d/${id}/fill`, { x: 7, y: 0, color: 0, onlyOver: 'empty', mask: [[6, 0, 2, 1]] });
  assert.equal(f.body.changed, 2);
});

test('mask: a bad entry is refused with a reason and nothing is painted', async () => {
  const id = await sprite('Mask bad');
  for (const mask of ['x', [[1]], [[0, 0, 0, 2]], [[0.5, 1]], [null]]) {
    const r = await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 8, h: 4, color: 0, mask });
    assert.equal(r.status, 400, JSON.stringify(mask));
    assert.match(r.body.error, /mask/);
  }
  assert.deepEqual(await rows(id), ['........', '........', '........', '........']);
});

test('presence: a masked selection carries its run lengths; a bad one keeps only the box', async () => {
  const id = await sprite('Sel presence');
  // a 3x2 box: row 0 selects x 0 and 2, row 1 selects all three -> runs 0,1,1,4
  await post(`/api/d/${id}/presence`, { author: 'ann', x: 1, y: 1, sel: { x: 1, y: 1, w: 3, h: 2, rle: [0, 1, 1, 4] } });
  const p = (await get(`/api/d/${id}/presence`)).find(q => q.author === 'ann');
  assert.deepEqual(p.sel, { x: 1, y: 1, w: 3, h: 2, rle: [0, 1, 1, 4] });
  await post(`/api/d/${id}/presence`, { author: 'bob', x: 1, y: 1, sel: { x: 1, y: 1, w: 3, h: 2, rle: [0, 1, 1] } });
  const q = (await get(`/api/d/${id}/presence`)).find(r => r.author === 'bob');
  assert.deepEqual(q.sel, { x: 1, y: 1, w: 3, h: 2 }, 'runs that do not add up to the box are dropped');
  await post(`/api/d/${id}/presence`, { author: 'cat', x: 1, y: 1, sel: { x: 0, y: 0, w: 2, h: 2, rle: new Array(5000).fill(0).concat([4]) } });
  assert.equal((await get(`/api/d/${id}/presence`)).find(r => r.author === 'cat').sel.rle, undefined, 'oversized runs are dropped');
});

test('crop: compare, diff and palette measure a crop of a reference, then a cell inside it', async () => {
  const id = await sprite('Crop', 4, 4);
  await post(`/api/d/${id}/rows`, { rows: ['.aa.', 'abba', 'abba', '.aa.'] });
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  await post(`/api/d/${id}/pixels`, { pixels: [[1, 1, 0]], frame: 1 });
  const sheet = Buffer.from(await (await fetch(`${base}/api/d/${id}/sheet.png?columns=2&pad=2`)).arrayBuffer());
  await fetch(base + '/api/refs?name=crop-sheet.png', { method: 'POST', body: sheet });
  const meta = await get(`/api/d/${id}/sheet.json?columns=2&pad=2`);
  const f1 = Object.values(meta.frames)[1].frame;
  const d = await get(`/api/d/${id}/diff?ref=crop-sheet.png&frame=1&crop=${f1.x},${f1.y},4,4`);
  assert.equal(d.exact, 1, 'the crop is exactly frame 1');
  assert.deepEqual(d.ref.crop, { x: f1.x, y: f1.y, w: 4, h: 4 });
  assert.match(d.ref.notes.join(' '), /Cropped to 4×4/);
  assert.ok((await get(`/api/d/${id}/diff?ref=crop-sheet.png&frame=0&crop=${f1.x},${f1.y},4,4`)).exact < 1);
  const c = await get(`/api/d/${id}/compare?ref=crop-sheet.png&frame=1&crop=${f1.x},${f1.y},4,4`);
  assert.deepEqual(c.reference.crop, { x: f1.x, y: f1.y, w: 4, h: 4 });
  const pal = await get(`/api/refs/crop-sheet.png/palette?crop=${f1.x},${f1.y},4,4`);
  assert.equal(pal.total, 12);
  for (const bad of ['1,2,3', '0,0,0,4', `0,0,${sheet.readUInt32BE(16) + 1},1`, 'a,b,c,d']) {
    const r = await fetch(`${base}/api/d/${id}/diff?ref=crop-sheet.png&crop=${bad}`);
    assert.equal(r.status, 400, bad);
    assert.match((await r.json()).error, /crop is x,y,w,h/);
  }
});

test('cli: --mask clips a paint (with --only-over too) and --crop reaches diff', async () => {
  const { execFileSync } = require('node:child_process');
  const id = await sprite('Cli mask');
  await post(`/api/d/${id}/rows`, { rows: ['aaaa....'] });
  const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'tandem'), ...args], { env: { ...process.env, TANDEM_URL: base, TANDEM_DOC: id, TANDEM_AUTHOR: 'cli' } }).toString();
  cli('rect', '0', '0', '8', '1', '1', '--mask', '2,0,6,1;0,0', '--only-over', '0');
  assert.equal((await rows(id))[0], 'babb....', 'only pixels in the mask (0, 2-7) that were slot 0 (0-3) change');
  const sheet = Buffer.from(await (await fetch(`${base}/api/d/${id}/canvas.png`)).arrayBuffer());
  await fetch(base + '/api/refs?name=cli-crop.png', { method: 'POST', body: sheet });
  const out = JSON.parse(cli('diff', 'cli-crop.png', '--crop', '0,0,4,1', '--json'));
  assert.deepEqual(out.ref.crop, { x: 0, y: 0, w: 4, h: 1 });
  assert.throws(() => cli('rect', '0', '0', '1', '1', '1', '--mask', '1,2,3'), /x,y or x,y,w,h/);
});
