// Notes on a sprite. Its own server, so a restart can read the notes back.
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
before(async () => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-notes-')); await start(); });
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

test('notes: add, pin to a pixel, resolve, reopen, delete, with an SSE event', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/frames`, { add: {} });
  const ac = new AbortController(), events = [];
  const es = await fetch(`${base}/api/d/${id}/events`, { signal: ac.signal });
  const reading = (async () => { const dec = new TextDecoder(); let buf = ''; try { for await (const ch of es.body) { buf += dec.decode(ch); let k; while ((k = buf.indexOf('\n\n')) >= 0) { const m = buf.slice(0, k); buf = buf.slice(k + 2); if (m.startsWith('event: notes')) events.push(JSON.parse(/data: (.*)/.exec(m)[1])); } } } catch {} })();

  const a = await post(`/api/d/${id}/notes`, { add: { text: 'Outline gap here', x: 2, y: 1, frame: 1 } }, 'reviewer');
  assert.equal(a.status, 200);
  assert.equal(a.body.note.author, 'reviewer');
  assert.deepEqual([a.body.note.pin.x, a.body.note.pin.y, a.body.note.pin.frame], [2, 1, 1]);
  await post(`/api/d/${id}/notes`, { add: 'Palette is good' });
  let list = (await get(`/api/d/${id}/notes`)).notes;
  assert.equal(list.length, 2);
  assert.equal(list[1].pin, null);

  // the pin follows its frame when frames move
  await post(`/api/d/${id}/frames`, { move: { from: 1, to: 0 } });
  list = (await get(`/api/d/${id}/notes`)).notes;
  assert.equal(list[0].pin.frame, 0);

  const r = await post(`/api/d/${id}/notes`, { resolve: a.body.note.id });
  assert.equal(r.body.note.resolved, true);
  assert.equal(r.body.note.resolvedBy, 'u');
  const o = await post(`/api/d/${id}/notes`, { resolve: a.body.note.id, resolved: false });
  assert.equal(o.body.note.resolved, false);
  const d = await post(`/api/d/${id}/notes`, { delete: a.body.note.id });
  assert.equal(d.body.notes.length, 1);
  assert.ok((await get(`/api/d/${id}/activity`)).some(x => x.text === 'left a note at 2, 1'));
  assert.ok((await get(`/api/d/${id}/canvas`)).notes.length === 1, 'canvas carries the notes for the page');

  await new Promise(res => setTimeout(res, 100));
  ac.abort(); await reading;
  assert.equal(events.length, 5);
  assert.equal(events[0].author, 'reviewer');
});

test('notes refuse empty text, a pin off the canvas and an unknown id', async () => {
  const id = await sprite();
  assert.equal((await post(`/api/d/${id}/notes`, { add: { text: '   ' } })).status, 400);
  assert.equal((await post(`/api/d/${id}/notes`, { add: { text: 'x', x: 9, y: 0 } })).status, 400);
  assert.equal((await post(`/api/d/${id}/notes`, { add: { text: 'x'.repeat(501) } })).status, 400);
  assert.equal((await post(`/api/d/${id}/notes`, { resolve: 'nope' })).status, 404);
  assert.equal((await post(`/api/d/${id}/notes`, {})).status, 400);
});

test('notes persist with the sprite across a restart', async () => {
  const id = await sprite();
  await post(`/api/d/${id}/notes`, { add: { text: 'Keep me', x: 0, y: 3 } });
  await stop(); await start();
  const list = (await get(`/api/d/${id}/notes`)).notes;
  assert.equal(list.length, 1);
  assert.equal(list[0].text, 'Keep me');
  assert.deepEqual([list[0].pin.x, list[0].pin.y, list[0].pin.frame], [0, 3, 0]);
});
