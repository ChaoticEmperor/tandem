// Undo and redo of frame changes. Its own server, so one test can restart it and read the history back.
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
before(async () => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-fu-')); await start(); });
after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body) => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'u', ...body }) });
  return { status: r.status, body: await r.json() };
};
const get = async route => (await fetch(base + route)).json();
let n = 0;
async function sprite() { // a fresh sprite with frames 0..2, each with one pixel in its own column
  const id = `fu${n++}`;
  await post('/api/docs', { name: id, width: 4, height: 4 });
  await post(`/api/d/${id}/palette`, { colors: ['#000000', '#ff0000'] });
  await post(`/api/d/${id}/frames`, { add: {}, author: 'setup' });
  await post(`/api/d/${id}/frames`, { add: {}, author: 'setup' });
  for (let i = 0; i < 3; i++) await post(`/api/d/${id}/pixels`, { frame: i, pixels: [[i, 0, 1]], author: 'setup' });
  const s = await get(`/api/d/${id}/canvas`);
  return { id, ids: s.frames.map(f => f.id), D: r => `/api/d/${id}/${r}` };
}
const frames = async D => (await get(D('canvas'))).frames;

test('undo of a frame delete brings it back with its pixels, timing and place; redo deletes it again', async () => {
  const { D, ids } = await sprite();
  await post(D('frames'), { set: { index: 1, ticks: 9 }, author: 'setup' });
  await post(D('frames'), { remove: 1 });
  assert.deepEqual((await frames(D)).map(f => f.id), [ids[0], ids[2]]);
  const u = await post(D('undo'), {});
  assert.equal(u.body.undid, 'frames');
  const f = await frames(D);
  assert.deepEqual(f.map(x => x.id), ids);
  assert.equal(f[1].ticks, 9);
  assert.equal(f[1].cels[Object.keys(f[1].cels)[0]][1], 1, 'its pixel is back');
  const r = await post(D('redo'), {});
  assert.equal(r.body.redid, 'frames');
  assert.deepEqual((await frames(D)).map(x => x.id), [ids[0], ids[2]]);
});

test('undo of an add removes the frame; redo puts the same frame back', async () => {
  const { D } = await sprite();
  const a = await post(D('frames'), { add: { after: 0 } });
  const added = (await frames(D))[a.body.frame].id;
  await post(D('undo'), {});
  assert.equal((await frames(D)).length, 3);
  await post(D('redo'), {});
  const f = await frames(D);
  assert.equal(f.length, 4);
  assert.equal(f[1].id, added);
});

test('undo of a move puts the frame back; redo moves it again', async () => {
  const { D, ids } = await sprite();
  await post(D('frames'), { move: { from: 0, to: 2 } });
  assert.deepEqual((await frames(D)).map(f => f.id), [ids[1], ids[2], ids[0]]);
  await post(D('undo'), {});
  assert.deepEqual((await frames(D)).map(f => f.id), ids);
  await post(D('redo'), {});
  assert.deepEqual((await frames(D)).map(f => f.id), [ids[1], ids[2], ids[0]]);
});

test('undo of a timing change restores the old duration or ticks', async () => {
  const { D } = await sprite();
  const was = (await frames(D))[0];
  await post(D('frames'), { set: { index: 0, ticks: 7 } });
  await post(D('frames'), { set: { index: 0, duration: 400 } });
  await post(D('undo'), {});
  assert.equal((await frames(D))[0].ticks, 7);
  await post(D('undo'), {});
  assert.equal((await frames(D))[0].duration, was.duration);
  await post(D('redo'), {});
  assert.equal((await frames(D))[0].ticks, 7);
});

test('undo of the loop setting restores it', async () => {
  const { D } = await sprite();
  await post(D('settings'), { loop: 'once' });
  await post(D('settings'), { loop: 'pingpong' });
  await post(D('undo'), {});
  assert.equal((await get(D('canvas'))).loop, 'once');
  const u = await post(D('undo'), {});
  assert.equal(u.body.undid, 'loop');
  assert.equal((await get(D('canvas'))).loopSource, 'guessed from the name');
  await post(D('redo'), {});
  assert.equal((await get(D('canvas'))).loop, 'once');
});

test('setAll and a set list change every frame as one undo step', async () => {
  const { D } = await sprite();
  const was = (await frames(D)).map(f => f.duration);
  await post(D('frames'), { setAll: { ticks: 5 } });
  assert.deepEqual((await frames(D)).map(f => f.ticks), [5, 5, 5]);
  await post(D('undo'), {});
  assert.deepEqual((await frames(D)).map(f => f.duration), was);
  await post(D('frames'), { set: [{ index: 0, ticks: 3 }, { index: 2, ticks: 8 }] });
  assert.deepEqual((await frames(D)).map(f => f.ticks).filter((_, i) => i !== 1), [3, 8]);
  await post(D('undo'), {});
  assert.deepEqual((await frames(D)).map(f => f.duration), was);
  // a bad value anywhere in the list changes nothing
  const bad = await post(D('frames'), { set: [{ index: 0, ticks: 4 }, { index: 1, ticks: 0 }] });
  assert.equal(bad.status, 400);
  assert.deepEqual((await frames(D)).map(f => f.duration), was);
});

test('frame and pixel undo interleave in order', async () => {
  const { D } = await sprite();
  await post(D('frames'), { add: { after: 2 } });            // frame 3
  await post(D('pixels'), { frame: 3, pixels: [[3, 3, 1]] }); // paint on it
  await post(D('frames'), { set: { index: 3, ticks: 6 } });
  await post(D('undo'), {}); // timing
  let f = await frames(D);
  assert.equal(f.length, 4); assert.notEqual(f[3].ticks, 6);
  assert.equal(f[3].cels[Object.keys(f[3].cels)[0]][15], 1);
  await post(D('undo'), {}); // the pixel
  f = await frames(D);
  assert.equal(f[3].cels[Object.keys(f[3].cels)[0]][15], -1);
  await post(D('undo'), {}); // the add
  assert.equal((await frames(D)).length, 3);
  for (let i = 0; i < 3; i++) await post(D('redo'), {});
  f = await frames(D);
  assert.equal(f.length, 4); assert.equal(f[3].ticks, 6);
  assert.equal(f[3].cels[Object.keys(f[3].cels)[0]][15], 1);
});

test('a pixel edit made before a frame delete comes back with the frame and can be undone after', async () => {
  const { D } = await sprite();
  await post(D('pixels'), { frame: 1, pixels: [[0, 3, 1]] });
  await post(D('frames'), { remove: 1 });
  await post(D('undo'), {}); // frame back
  await post(D('undo'), {}); // then my pixel on it
  const f = await frames(D);
  assert.equal(f[1].cels[Object.keys(f[1].cels)[0]][12], -1);
});

test('undoing an add is refused once someone else has painted that frame; their pixels stay', async () => {
  const { D } = await sprite();
  const a = await post(D('frames'), { add: {}, author: 'me' });
  await post(D('pixels'), { frame: a.body.frame, pixels: [[1, 1, 1]], author: 'them' });
  await post(D('pixels'), { frame: 0, pixels: [[3, 3, 1]], author: 'me' }); // an older edit of mine, on another frame
  await post(D('undo'), { author: 'me' }); // that pixel
  const r = await post(D('undo'), { author: 'me' });
  assert.equal(r.body.changed, 0);
  assert.equal(r.body.undid, null);
  assert.match(r.body.reason, /changed by them/);
  const f = await frames(D);
  assert.equal(f.length, 4, 'the frame stays');
  assert.equal(f[3].cels[Object.keys(f[3].cels)[0]][5], 1, 'their pixel stays');
  // the refused step is dropped, so undo goes on (nothing older of mine here)
  assert.equal((await post(D('undo'), { author: 'me' })).body.undid, null);
  // once they undo their paint, an add of mine is undoable again
  const b = await post(D('frames'), { add: {}, author: 'me' });
  await post(D('pixels'), { frame: b.body.frame, pixels: [[2, 2, 1]], author: 'them' });
  await post(D('undo'), { author: 'them' });
  assert.equal((await post(D('undo'), { author: 'me' })).body.undid, 'frames');
});

test('a timing undo is refused when someone else has since changed that frame\'s timing', async () => {
  const { D } = await sprite();
  await post(D('frames'), { set: { index: 0, ticks: 4 }, author: 'me' });
  await post(D('frames'), { set: { index: 0, ticks: 9 }, author: 'them' });
  const r = await post(D('undo'), { author: 'me' });
  assert.match(r.body.reason, /timing has been changed/);
  assert.equal((await frames(D))[0].ticks, 9);
});

test('frame history survives a restart, removed frame included', async () => {
  const { D, ids } = await sprite();
  await post(D('frames'), { remove: 2 });
  await post(D('frames'), { move: { from: 0, to: 1 } });
  await stop(); await start();
  const h = JSON.parse(fs.readFileSync(path.join(dataDir, 'docs', D('').split('/')[3] + '.history.json'), 'utf8'));
  const rm = h.history.find(e => e.kind === 'frames' && e.steps[0].t === 'remove');
  assert.ok(rm.steps[0].frame.cels[Object.keys(rm.steps[0].frame.cels)[0]].length < 16, 'cels are run-length packed on disk');
  await post(D('undo'), {});
  await post(D('undo'), {});
  const f = await frames(D);
  assert.deepEqual(f.map(x => x.id), ids);
  assert.equal(f[2].cels[Object.keys(f[2].cels)[0]][2], 1, 'the removed frame\'s pixel is back');
});

test('tandem undo after a frame delete brings the frame back', async () => {
  const { id, D } = await sprite();
  await post(D('frames'), { remove: 0, author: 'cli' });
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'tandem'), 'undo'], { env: { ...process.env, TANDEM_URL: base, TANDEM_DOC: id, TANDEM_AUTHOR: 'cli' } });
  assert.equal((await frames(D)).length, 3);
});
