// Colour-mask painting (onlyOver) and pattern fill.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let proc, base, dataDir;
async function start() {
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', '0', '--data', dataDir, '--size', '4x4'], { stdio: ['ignore', 'pipe', 'inherit'] });
  base = await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { const m = /http:\/\/[\d.]+:(\d+)/.exec(String(d)); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.on('exit', c => reject(new Error('server exited ' + c)));
  });
}
async function stop() { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; } // the server saves on exit
before(async () => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-bn-')); await start(); });
after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body, author = 'u') => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, ...body }) });
  return { status: r.status, body: await r.json() };
};
const get = async route => (await fetch(base + route)).json();
let n = 0;
async function sprite(w = 4, h = 4) { // palette 0 #000000, 1 #ff0000, 2 #00ff00, 3 #0000ff
  const id = `bn${n++}`;
  await post('/api/docs', { name: id, width: w, height: h });
  await post(`/api/d/${id}/palette`, { colors: ['#000000', '#ff0000', '#00ff00', '#0000ff'] });
  return id;
}
const rowsOf = async id => (await fetch(`${base}/api/d/${id}/canvas.txt?rulers=0`)).text().then(t => t.split('\n\n')[1].trim().split('\n'));

test('onlyOver: a stroke changes only pixels that have that colour now', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/rows`, { rows: ['bb..', 'b...', '....', '....'] });
  const r = await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 4, h: 2, color: 2, onlyOver: 1 });
  assert.equal(r.body.changed, 3);
  assert.deepEqual((await rowsOf(id)).slice(0, 2), ['cc..', 'c...']);
  // by hex, on pixels and lines too
  const p = await post(`/api/d/${id}/pixels`, { pixels: [[0, 0, 3], [3, 3, 3]], onlyOver: '#00ff00' });
  assert.equal(p.body.changed, 1);
  // "empty" paints only where the layer is clear
  const e = await post(`/api/d/${id}/line`, { x0: 0, y0: 1, x1: 3, y1: 1, color: 0, onlyOver: 'empty' });
  assert.equal(e.body.changed, 3);
  assert.equal((await rowsOf(id))[1], 'caaa');
});

test('onlyOver: a colour no pixel can have is refused and paints nothing', async () => {
  const id = await sprite();
  const r = await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 2, h: 2, color: '#123456', onlyOver: '#abcdef' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not in the palette/);
  const s = await get(`/api/d/${id}/canvas`);
  assert.ok(!s.palette.includes('#123456'), 'the refused paint added no colour');
  assert.equal((await post(`/api/d/${id}/pixels`, { pixels: [[0, 0, 1]], onlyOver: 9 })).status, 400);
});

test('onlyOver works in a batch and its undo puts the pixels back', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/rows`, { rows: ['bcbc'] });
  const r = await post(`/api/d/${id}/batch`, { ops: [{ op: 'rect', x: 0, y: 0, w: 4, h: 1, color: 3, onlyOver: 1 }] });
  assert.equal(r.body.results[0].changed, 2);
  assert.equal((await rowsOf(id))[0], 'dcdc');
  await post(`/api/d/${id}/undo`, {});
  assert.equal((await rowsOf(id))[0], 'bcbc');
});

test('pattern fill tiles the region from the canvas origin', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/rows`, { rows: ['aaaa', 'aaaa', 'aaaa', 'abbb'] });
  const r = await post(`/api/d/${id}/fill`, { x: 1, y: 1, pattern: { cells: [[0, 1], [1, 0]], colors: [2, 3] } });
  assert.equal(r.body.changed, 13);
  assert.deepEqual(await rowsOf(id), ['cdcd', 'dcdc', 'cdcd', 'dbbb']);
});

test('pattern fill: strings, "keep" and "." leave pixels alone, null clears', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 4, h: 2, color: 1 });
  await post(`/api/d/${id}/fill`, { x: 0, y: 0, pattern: { cells: ['10', '..'], colors: ['keep', 3] } });
  assert.deepEqual((await rowsOf(id)).slice(0, 2), ['dbdb', 'bbbb']);
  const id2 = await sprite();
  await post(`/api/d/${id2}/rect`, { x: 0, y: 0, w: 4, h: 1, color: 1 });
  await post(`/api/d/${id2}/fill`, { x: 0, y: 0, pattern: { cells: [[0, 1, 1]], colors: [null, '#00ff00'] } });
  assert.equal((await rowsOf(id2))[0], '_cc_'.replace(/_/g, '.'));
});

test('pattern fill by name uses the built-in tile', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/fill`, { x: 0, y: 0, pattern: { name: 'lines-h', colors: [2, 3] } });
  assert.deepEqual(await rowsOf(id), ['dddd', 'cccc', 'dddd', 'cccc']);
  assert.match((await post(`/api/d/${id}/fill`, { x: 0, y: 0, pattern: { name: 'zigzag', colors: [2, 3] } })).body.error, /No built-in pattern/);
});

test('pattern fill refuses bad tiles with a reason', async () => {
  const id = await sprite();
  const bad = async pattern => (await post(`/api/d/${id}/fill`, { x: 0, y: 0, pattern })).body.error;
  assert.match(await bad({ cells: [[0, 1], [1]], colors: [0, 1] }), /same length/);
  assert.match(await bad({ cells: [[0, 2]], colors: [0, 1] }), /not a colour index/);
  assert.match(await bad({ cells: [], colors: [0] }), /1 to 32 rows/);
  assert.match(await bad({ cells: [[0]] }), /pattern needs/);
});
