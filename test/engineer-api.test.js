// The craft checks through the API: lint merges them in, anim-lint (or lint?frames=all) checks the
// animation, checks= filters, thresholds pass through. Starts its own server on a free port.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let proc, base, dataDir;
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-eng-'));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', '0', '--data', dataDir, '--size', '16x16'], { stdio: ['ignore', 'pipe', 'inherit'] });
  base = await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { const m = /http:\/\/[\d.]+:(\d+)/.exec(String(d)); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.on('exit', c => reject(new Error('server exited ' + c)));
  });
});
after(async () => { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body) => (await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'test', ...body }) })).json();
const get = async route => (await fetch(base + route)).json();

test('lint adds the craft checks, filters with checks= and takes thresholds', async () => {
  // a right triangle whose slope has a 1-3-1 step, in pure black
  const rows = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13].map(w => 'k'.repeat(w).padEnd(16, '.'));
  await post('/api/rows', { x: 0, y: 0, rows, legend: { k: '#000000' } });
  const all = await get('/api/lint');
  assert.ok(all.counts.jaggy >= 1 && all.counts['pure-black'] === 1, JSON.stringify(all.counts));
  assert.ok('light' in all);
  const only = await get('/api/lint?checks=jaggy');
  assert.deepEqual([...new Set(only.issues.map(i => i.kind))], ['jaggy']);
  const loose = await get('/api/lint?checks=jaggy&jaggy=2');
  assert.equal(loose.issues.length, 0);
});

test('anim-lint reports timing, duplicate frames and the ground line', async () => {
  await post('/api/frames', { add: { copy: true } });
  await post('/api/frames', { set: { index: 0, duration: 90 } });
  const r = await get('/api/anim-lint');
  assert.equal(r.frames, 2);
  assert.ok(r.issues.some(i => i.kind === 'ticks' && i.frame === 0 && i.suggest === 83));
  assert.ok(r.issues.some(i => i.kind === 'dup-frame' && i.frame === 1));
  assert.deepEqual(r.ground, [10, 10]);
  const all = await get('/api/lint?frames=all&checks=ticks');
  assert.equal(all.frames.length, 2);
  assert.deepEqual(Object.keys(all.counts), ['ticks']);
});

test('doubles=edge judges doubled corners only on the silhouette', async () => {
  const id = (await post('/api/docs', { name: 'doubles', width: 8, height: 8 })).id;
  // outlined box with an interior dark line that turns a doubled corner at (3,3)
  await post(`/api/d/${id}/rows`, { x: 0, y: 0, legend: { o: '#20141c', m: '#c08040' }, rows: [
    'oooooooo', 'ommmmmmo', 'ommmmmmo', 'ommooooo', 'ommommmo', 'ommommmo', 'ommmmmmo', 'oooooooo'] });
  const all = await get(`/api/d/${id}/lint?checks=double`);
  const edge = await get(`/api/d/${id}/lint?checks=double&doubles=edge`);
  assert.ok(all.issues.some(i => i.x === 3 && i.y === 3), JSON.stringify(all.issues.map(i => [i.x, i.y])));
  assert.ok(!edge.issues.some(i => i.x === 3 && i.y === 3));
  assert.ok(edge.issues.every(i => i.x === 0 || i.y === 0 || i.x === 7 || i.y === 7));
  assert.equal((await fetch(`${base}/api/d/${id}/lint?doubles=some`)).status, 400);
});
