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
after(async () => { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; fs.rmSync(dataDir, { recursive: true, force: true }); }); // the server saves on exit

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

// ---------- phase 2: layers, frames, drafts, redo, exports ----------
test('a new sprite has one layer and one frame', async () => {
  await post('/api/docs', { name: 'Anim', width: 4, height: 4 });
  const s = await get('/api/d/anim/canvas');
  assert.equal(s.layers.length, 1);
  assert.equal(s.frames.length, 1);
});

test('layers: paint on two layers; the composite shows the top one; hiding it reveals the lower', async () => {
  const add = await post('/api/d/anim/layers', { add: { name: 'Top' } });
  assert.equal(add.status, 200);
  await post('/api/d/anim/pixels', { pixels: [[0, 0, '#111111']], layer: 0 });
  await post('/api/d/anim/pixels', { pixels: [[0, 0, '#eeeeee']], layer: 'Top' });
  assert.equal((await get('/api/d/anim/canvas')).rows[0][0], '#eeeeee');
  const top = (await get('/api/d/anim/canvas')).layers[1];
  await post('/api/d/anim/layers', { set: { id: top.id, visible: false } });
  assert.equal((await get('/api/d/anim/canvas')).rows[0][0], '#111111');
  await post('/api/d/anim/layers', { set: { id: top.id, visible: true } });
  const onlyBottom = await text('/api/d/anim/canvas.txt?layer=0&rulers=0');
  assert.match(onlyBottom, /layer "Layer 1"/);
});

test('a locked layer refuses edits', async () => {
  const top = (await get('/api/d/anim/canvas')).layers[1];
  await post('/api/d/anim/layers', { set: { id: top.id, locked: true } });
  const r = await post('/api/d/anim/pixels', { pixels: [[1, 1, '#eeeeee']], layer: top.id });
  assert.equal(r.status, 409);
  await post('/api/d/anim/layers', { set: { id: top.id, locked: false } });
});

test('merge down folds a layer into the one below', async () => {
  const top = (await get('/api/d/anim/canvas')).layers[1];
  await post('/api/d/anim/layers', { merge: top.id });
  const s = await get('/api/d/anim/canvas');
  assert.equal(s.layers.length, 1);
  assert.equal(s.rows[0][0], '#eeeeee');
});

test('frames: copy a frame, edit it, and frames stay independent', async () => {
  await post('/api/d/anim/frames', { add: { copy: true } });
  await post('/api/d/anim/pixels', { pixels: [[3, 3, '#ff0000']], frame: 1 });
  const f0 = await text('/api/d/anim/canvas.txt?frame=0&rulers=0'), f1 = await text('/api/d/anim/canvas.txt?frame=1&rulers=0');
  assert.notEqual(f0.split('\n\n')[1], f1.split('\n\n')[1]);
  await post('/api/d/anim/frames', { set: { index: 1, duration: 250 } });
  assert.equal((await get('/api/d/anim/canvas')).frames[1].duration, 250);
});

test('redo brings back what undo removed, and a new edit ends the redo trail', async () => {
  await post('/api/d/anim/pixels', { pixels: [[2, 2, '#00ff00']], author: 'r' });
  await post('/api/d/anim/undo', { author: 'r' });
  assert.equal((await get('/api/d/anim/canvas')).rows[2][2], null);
  await post('/api/d/anim/redo', { author: 'r' });
  assert.equal((await get('/api/d/anim/canvas')).rows[2][2], '#00ff00');
  await post('/api/d/anim/undo', { author: 'r' });
  await post('/api/d/anim/pixels', { pixels: [[1, 2, '#00ff00']], author: 'r' });
  const r = await post('/api/d/anim/redo', { author: 'r' });
  assert.equal(r.body.changed, 0);
});

test('drafts: an agent paints into its own draft layer; accept merges it, reject drops it', async () => {
  await post('/api/d/anim/pixels', { pixels: [[0, 3, '#0000ff']], draft: true, author: 'agent' });
  let s = await get('/api/d/anim/canvas');
  const draft = s.layers.find(l => l.draft === 'agent');
  assert.ok(draft, 'draft layer made');
  assert.equal(s.rows[3][0], '#0000ff', 'drafts show in the composite');
  await post('/api/d/anim/layers', { accept: draft.id });
  s = await get('/api/d/anim/canvas');
  assert.ok(!s.layers.some(l => l.draft));
  assert.equal(s.rows[3][0], '#0000ff', 'accepted pixels stay');
  await post('/api/d/anim/pixels', { pixels: [[1, 3, '#0000ff']], draft: true, author: 'agent' });
  const d2 = (await get('/api/d/anim/canvas')).layers.find(l => l.draft);
  await post('/api/d/anim/layers', { reject: d2.id });
  assert.equal((await get('/api/d/anim/canvas')).rows[3][1], null, 'rejected pixels gone');
});

test('exports: sprite sheet PNG + JSON and an animated GIF', async () => {
  const sheet = await fetch(base + '/api/d/anim/sheet.png?scale=2');
  const buf = Buffer.from(await sheet.arrayBuffer());
  assert.equal(buf.readUInt32BE(16), 4 * 2 * 2, 'two frames side by side at scale 2');
  const j = await get('/api/d/anim/sheet.json?scale=2');
  assert.equal(j.frames.length, 2);
  assert.equal(j.frames[1].frame.x, 8);
  assert.equal(j.frames[1].duration, 250);
  const g = Buffer.from(await (await fetch(base + '/api/d/anim/anim.gif?scale=3')).arrayBuffer());
  assert.equal(g.subarray(0, 6).toString(), 'GIF89a');
  assert.equal(g.readUInt16LE(6), 12);
  assert.equal(g[g.length - 1], 0x3b, 'GIF trailer');
});

test('activity is kept per sprite', async () => {
  await post('/api/docs', { name: 'Act A', width: 4, height: 4 });
  await post('/api/docs', { name: 'Act B', width: 4, height: 4 });
  await post('/api/d/act-a/pixels', { pixels: [[0, 0, 1]], author: 'p' });
  const a = await get('/api/d/act-a/activity'), b = await get('/api/d/act-b/activity');
  assert.ok(a.some(x => x.author === 'p' && /painted/.test(x.text)));
  assert.equal(b.length, 0);
});

test('references attach to one sprite, not all', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const up = await fetch(base + '/api/refs?name=r.png&doc=act-a&author=p', { method: 'POST', body: png });
  assert.equal(up.status, 200);
  assert.deepEqual((await get('/api/d/act-a/canvas')).refs, ['r.png']);
  assert.deepEqual((await get('/api/d/act-b/canvas')).refs, []);
  await post('/api/d/act-b/refs', { add: 'r.png' });
  assert.deepEqual((await get('/api/d/act-b/canvas')).refs, ['r.png']);
  await post('/api/d/act-a/refs', { remove: 'r.png' });
  assert.deepEqual((await get('/api/d/act-a/canvas')).refs, []);
});

// ---------- phase 3 ----------
test('ellipse: outline is one pixel wide, filled covers the inside', async () => {
  await post('/api/docs', { name: 'Shapes', width: 9, height: 9 });
  await post('/api/d/shapes/ellipse', { x: 0, y: 0, w: 9, h: 9, color: 0 });
  const t = (await text('/api/d/shapes/canvas.txt?rulers=0')).split('\n\n')[1].trim().split('\n');
  assert.equal(t[4][4], '.', 'centre empty');
  assert.equal(t[4][0], 'a', 'left edge');
  await post('/api/d/shapes/ellipse', { x: 0, y: 0, w: 9, h: 9, color: 1, filled: true });
  const f = (await text('/api/d/shapes/canvas.txt?rulers=0')).split('\n\n')[1].trim().split('\n');
  assert.equal(f[4][4], 'b');
});

test('fill modes: all replaces every pixel of a colour; diagonal crosses corners', async () => {
  await post('/api/d/shapes/canvas', { width: 9, height: 9 });
  await post('/api/d/shapes/rows', { rows: ['a.a', '.a.', 'a.a'] });
  await post('/api/d/shapes/fill', { x: 0, y: 0, color: 1, mode: 'diagonal' });
  let t = (await text('/api/d/shapes/canvas.txt?rulers=0')).split('\n\n')[1].trim().split('\n');
  assert.equal(t[2][2], 'b', 'diagonal neighbours filled');
  await post('/api/d/shapes/rows', { x: 6, y: 6, rows: ['b'] });
  await post('/api/d/shapes/fill', { x: 0, y: 0, color: 2, mode: 'all' });
  t = (await text('/api/d/shapes/canvas.txt?rulers=0')).split('\n\n')[1].trim().split('\n');
  assert.equal(t[6][6], 'c', 'a far, unconnected pixel of the same colour changed too');
});

test('palette insert puts a ramp next to its colour and keeps pixels on their colours', async () => {
  await post('/api/d/shapes/canvas', { width: 9, height: 9 });
  await post('/api/d/shapes/palette', { colors: ['#000000', '#ff0000', '#0000ff'] });
  await post('/api/d/shapes/pixels', { pixels: [[0, 0, 2]] });
  await post('/api/d/shapes/palette', { insert: { at: 2, colors: ['#ff5555', '#ffaaaa'] } });
  const s = await get('/api/d/shapes/canvas');
  assert.deepEqual(s.palette, ['#000000', '#ff0000', '#ff5555', '#ffaaaa', '#0000ff']);
  assert.equal(s.rows[0][0], '#0000ff', 'the blue pixel is still blue');
});

// ---------- phase 4 ----------
test('the tile grid is saved with the sprite and shown to agents', async () => {
  await post('/api/docs', { name: 'Tiles', width: 32, height: 32 });
  assert.equal((await post('/api/d/tiles/settings', { grid: 16 })).body.grid, 16);
  assert.equal((await get('/api/d/tiles/canvas')).grid, 16);
  assert.match(await text('/api/d/tiles/canvas.txt'), /tile grid: 16 px/);
  assert.equal((await post('/api/d/tiles/settings', { grid: 1 })).status, 400);
});

// ---------- phase 5 ----------
test('lint finds stray pixels and doubled corners, with coordinates', async () => {
  await post('/api/docs', { name: 'Lint', width: 8, height: 8 });
  await post('/api/d/lint/palette', { colors: ['#000000', '#ffffff'] });
  await post('/api/d/lint/rows', { rows: ['a.......', '........', '..a.....', '..aa....', '...a....', '........', '......b.', '........'] });
  const r = await get('/api/d/lint/lint');
  assert.ok(r.issues.some(i => i.kind === 'stray' && i.x === 0 && i.y === 0), 'stray at 0,0');
  assert.ok(r.issues.some(i => i.kind === 'double' && i.x === 2 && i.y === 3), 'doubled corner at 2,3');
});

test('compare reports shape and darkness differences against a PNG reference', async () => {
  // a 4x8 dark reference: tall and narrow, all black
  const png = await (await fetch(base + '/api/d/lint/canvas.png')).arrayBuffer(); // any PNG to prove decoding
  await fetch(base + '/api/refs?name=probe.png', { method: 'POST', body: Buffer.from(png) });
  const r = await get('/api/d/lint/compare?ref=probe.png');
  assert.equal(r.reference.canvas[0], 8);
  assert.deepEqual(r.sprite.box, r.reference.box, 'a sprite compared with its own export matches');
  assert.ok(Array.isArray(r.notes) && r.notes.length);
});

test('lint: key green, holes and outline gaps (flora\'s checks)', async () => {
  await post('/api/docs', { name: 'Critic', width: 7, height: 7 });
  await post('/api/d/critic/palette', { colors: ['#000000', '#c08040', '#00ff00'] });
  await post('/api/d/critic/rows', { rows: ['.aaaaa.', '.abbba.', '.ab.ba.', '.abcba.', '.abbbb.', '.aaaaa.', '.......'] });
  const r = await get('/api/d/critic/lint');
  assert.ok(r.issues.some(i => i.kind === 'key-green' && i.x === 3 && i.y === 3), 'key green at 3,3');
  assert.ok(r.issues.some(i => i.kind === 'hole' && i.x === 3 && i.y === 2), 'hole at 3,2');
  assert.ok(r.outlined, 'outlined art detected');
  assert.ok(r.issues.some(i => i.kind === 'contour-gap' && i.x === 5 && i.y === 4), 'outline gap at 5,4');
  assert.equal(typeof r.strayShare, 'number');
});

// ---------- phase 6 ----------
test('painting over pixels someone else just changed is reported as a clash', async () => {
  await post('/api/docs', { name: 'Clash', width: 4, height: 4 });
  await post('/api/d/clash/pixels', { pixels: [[1, 1, 0]], author: 'ann' });
  const r = await post('/api/d/clash/pixels', { pixels: [[1, 1, 1]], author: 'bob' });
  assert.equal(r.body.overwrote, 1);
  assert.ok((await get('/api/d/clash/activity')).some(a => /painted over 1 px that ann had just changed/.test(a.text)));
  const own = await post('/api/d/clash/pixels', { pixels: [[1, 1, 2]], author: 'bob' });
  assert.equal(own.body.overwrote, undefined, 'painting over your own pixels is not a clash');
});

test('undo history is written to disk so a restart keeps it', async () => {
  await post('/api/d/clash/pixels', { pixels: [[2, 2, 0]], author: 'keep' });
  await new Promise(r => setTimeout(r, 450)); // past the save debounce
  const h = JSON.parse(fs.readFileSync(path.join(dataDir, 'docs', 'clash.history.json'), 'utf8'));
  assert.ok(h.history.some(e => e.author === 'keep'));
});

test('a palette change can be undone while nobody has edited since', async () => {
  await post('/api/docs', { name: 'PalUndo', width: 4, height: 4 });
  await post('/api/d/palundo/palette', { colors: ['#000000', '#884422', '#223388'] });
  await post('/api/d/palundo/pixels', { pixels: [[0, 0, 1], [1, 0, 2]] });
  await post('/api/d/palundo/palette', { remove: 1, into: 2, author: 'pa' });
  assert.equal((await get('/api/d/palundo/canvas')).rows[0][0], '#223388', 'merged');
  const u = await post('/api/d/palundo/undo', { author: 'pa' });
  assert.equal(u.body.undid, 'palette');
  const s = await get('/api/d/palundo/canvas');
  assert.deepEqual(s.palette, ['#000000', '#884422', '#223388']);
  assert.equal(s.rows[0][0], '#884422', 'the brown pixel is back');
  // after someone else edits, the palette undo is refused rather than overwriting their work
  await post('/api/d/palundo/palette', { set: { index: 0, color: '#111111' }, author: 'pa' });
  await post('/api/d/palundo/pixels', { pixels: [[3, 3, 0]], author: 'other' });
  const refused = await post('/api/d/palundo/undo', { author: 'pa' });
  assert.equal(refused.body.undid, null);
  assert.match(refused.body.reason, /changed since/);
});

test('batch paints several layers in one request; png can flatten onto a backdrop', async () => {
  await post('/api/docs', { name: 'Batch', width: 2, height: 1 });
  await post('/api/d/batch/layers', { add: { name: 'Top' } });
  const r = await post('/api/d/batch/batch', { ops: [{ op: 'rows', layer: 0, rows: ['a.'] }, { op: 'rows', layer: 'Top', rows: ['.b'] }] });
  assert.equal(r.body.results.length, 2);
  const s = await get('/api/d/batch/canvas');
  assert.deepEqual(s.rows[0], [s.palette[0], s.palette[1]]);
  const png = Buffer.from(await (await fetch(base + '/api/d/batch/canvas.png?bg=ff0000')).arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
});

test('import: a PNG sheet becomes a sprite split into frames, with its colours as the palette', async () => {
  // make a 2-frame 4x4 sheet with Tandem itself, then import its sheet export
  await post('/api/docs', { name: 'Src', width: 4, height: 4 });
  await post('/api/d/src/palette', { colors: ['#112233', '#ffcc00'] });
  await post('/api/d/src/rows', { rows: ['ab..', 'ab..'] });
  await post('/api/d/src/frames', { add: true });
  await post('/api/d/src/rows', { rows: ['..ba', '..ba'], frame: 1 });
  const sheet = Buffer.from(await (await fetch(base + '/api/d/src/sheet.png')).arrayBuffer());
  const r = await (await fetch(base + '/api/import?name=Imported%20Sheet&fw=4&fh=4&author=t', { method: 'POST', body: sheet })).json();
  assert.equal(r.frames, 2); assert.equal(r.colours, 2);
  const s = await get('/api/d/imported-sheet/canvas');
  assert.equal(s.rows[0][0], '#112233');
  const t1 = await text('/api/d/imported-sheet/canvas.txt?frame=1&rulers=0');
  assert.match(t1, /\.\.ba/);
  // a frame of the wrong size is refused with a reason
  const bad = await fetch(base + '/api/d/imported-sheet/import-frame', { method: 'POST', body: sheet });
  assert.equal(bad.status, 400);
});

// ---------- measuring against references ----------
const bytes = async route => Buffer.from(await (await fetch(base + route)).arrayBuffer());
const upRef = async (name, buf) => (await fetch(base + '/api/refs?name=' + encodeURIComponent(name), { method: 'POST', body: buf })).json();
// a 6x6 figure: dark ink ring (#32222e, a tinted near-black) round an orange body and a white eye
const FIG = ['.aaaa.', 'abbcba', 'abbbba', 'abbbba', '.abba.', '..aa..'];
async function figure(name, rows = FIG) {
  const r = await post('/api/docs', { name, width: 6, height: 6 });
  await post(`/api/d/${r.body.id}/palette`, { colors: ['#32222e', '#ff8800', '#ffffff'] });
  await post(`/api/d/${r.body.id}/rows`, { rows });
  return r.body.id;
}

test('diff: a frame against its own export is exact; a changed pixel is listed', async () => {
  const id = await figure('Diff A');
  await upRef('diff-a.png', await bytes(`/api/d/${id}/canvas.png`));
  const same = await get(`/api/d/${id}/diff?ref=diff-a.png`);
  assert.deepEqual([same.exact, same.silhouette, same.placement, same.mismatchCount], [1, 1, 1, 0]);
  assert.deepEqual(same.bestShift, { dx: 0, dy: 0, exact: 1 });
  assert.equal(same.size.same, true);
  await post(`/api/d/${id}/pixels`, { pixels: [[3, 1, '#ff8800'], [0, 0, '#ff8800']] });
  const d = await get(`/api/d/${id}/diff?ref=diff-a.png`);
  assert.equal(d.mismatchCount, 2);
  assert.deepEqual(d.mismatches.find(m => m[0] === 3 && m[1] === 1), [3, 1, '#ff8800', '#ffffff']);
  assert.deepEqual(d.mismatches.find(m => m[0] === 0 && m[1] === 0), [0, 0, '#ff8800', null]);
  assert.ok(d.exact < 1 && d.silhouette < 1);
});

test('diff: placement forgives recolouring, bestShift finds a misregistered frame', async () => {
  const id = await figure('Diff B');
  await upRef('diff-b.png', await bytes(`/api/d/${id}/canvas.png`));
  await post(`/api/d/${id}/palette`, { set: { index: 1, color: '#00aaff' } });   // body recoloured
  const r = await get(`/api/d/${id}/diff?ref=diff-b.png`);
  assert.ok(r.exact < 0.6, 'colours differ');
  assert.equal(r.placement, 1, 'every colour maps to one reference colour');
  assert.equal(r.colourMap['#00aaff'], '#ff8800');
  // the same figure drawn one pixel left: moving it right by 1 matches
  const sh = await figure('Diff C', FIG.map(row => row.slice(1) + '.'));
  const s = await get(`/api/d/${sh}/diff?ref=diff-a.png`);
  assert.ok(s.exact < 1);
  assert.deepEqual([s.bestShift.dx, s.bestShift.dy], [1, 0]);
});

test('diff and compare measure one cell of a sheet with cell=WxH&index=', async () => {
  const id = await figure('Diff Sheet');
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  await post(`/api/d/${id}/pixels`, { pixels: [[2, 2, '#ffffff']], frame: 1 });
  await upRef('diff-sheet.png', await bytes(`/api/d/${id}/sheet.png?columns=1`));   // 6x12, two cells down
  assert.equal((await get(`/api/d/${id}/diff?ref=diff-sheet.png&frame=1&cell=6x6&index=1`)).exact, 1);
  assert.ok((await get(`/api/d/${id}/diff?ref=diff-sheet.png&frame=1&cell=6x6&index=0`)).exact < 1);
  const whole = await get(`/api/d/${id}/diff?ref=diff-sheet.png`);
  assert.match(whole.size.note, /Sizes differ/);
  const c = await get(`/api/d/${id}/compare?ref=diff-sheet.png&cell=6x6&index=1&frame=1`);
  assert.deepEqual(c.reference.cell, { w: 6, h: 6, index: 1, x: 0, y: 6, columns: 1, rows: 2 });
  assert.match(c.notes[0], /cell 1 of a 1×2 sheet/);
  const bad = await fetch(base + `/api/d/${id}/diff?ref=diff-sheet.png&cell=6x6&index=2`);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /index runs from 0 to 1/);
});

test('diff.png renders the frame with mismatches marked in red', async () => {
  const id = await figure('Diff Png');
  await upRef('diff-png.png', await bytes(`/api/d/${id}/canvas.png`));
  await post(`/api/d/${id}/pixels`, { pixels: [[0, 0, '#ff8800']] });
  const r = await fetch(base + `/api/d/${id}/diff.png?ref=diff-png.png&scale=8`);
  assert.equal(r.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await r.arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [48, 48]);
});

test('compare brings an enlarged reference to 1x and ignores an opaque backdrop, keeping inner white', async () => {
  const id = await figure('Cmp Prep');
  const mine = await get(`/api/d/${id}/compare?ref=diff-a.png`);
  await upRef('cmp-big.png', await bytes(`/api/d/${id}/canvas.png?scale=4&bg=ffffff`));   // 24x24 on white
  const r = await get(`/api/d/${id}/compare?ref=cmp-big.png`);
  assert.equal(r.reference.scale, 4);
  assert.equal(r.reference.backdrop, '#ffffff');
  assert.match(r.notes.join(' '), /enlarged 4×/);
  assert.match(r.notes.join(' '), /#ffffff backdrop/);
  assert.deepEqual(r.reference.box, r.sprite.box);
  assert.equal(r.reference.pixels, r.sprite.pixels, 'the white eye inside the figure is kept');
  assert.equal(r.reference.pixels, mine.sprite.pixels);
  assert.equal((await get(`/api/d/${id}/diff?ref=cmp-big.png`)).exact, 1);
});

test('compare: tinted ink counts as dark, dark= overrides, unlike subjects get no size advice', async () => {
  const id = await figure('Cmp Dark');
  const r = await get(`/api/d/${id}/compare?ref=diff-a.png`);
  assert.ok(r.sprite.darkShare > 0.4, `#32222e outline counts as dark (got ${r.sprite.darkShare})`);
  assert.equal(r.sprite.dark.outline, '#32222e');
  const low = await get(`/api/d/${id}/compare?ref=diff-a.png&dark=0.1`);
  assert.equal(low.sprite.darkShare, 0);
  assert.equal((await fetch(base + `/api/d/${id}/compare?ref=diff-a.png&dark=7`)).status, 400);
  // a thin vertical stroke against the round figure
  const thin = await figure('Cmp Thin', ['..a...', '..a...', '..a...', '..a...', '..a...', '..a...']);
  const u = await get(`/api/d/${thin}/compare?ref=diff-a.png`);
  assert.match(u.notes.join(' '), /may not be the same kind/);
  assert.doesNotMatch(u.notes.join(' '), /Height:|Width:|Shape:/);
});

test('ref palette lists a reference\'s colours by count, for a cell too', async () => {
  const r = await get('/api/refs/diff-a.png/palette');
  assert.deepEqual(r.colours.map(c => c.hex), ['#32222e', '#ff8800', '#ffffff']);
  assert.deepEqual(r.colours.map(c => c.count), [14, 13, 1]);
  assert.equal(r.total, 28);
  const c = await get('/api/refs/diff-sheet.png/palette?cell=6x6&index=1');
  assert.equal(c.colours.find(x => x.hex === '#ffffff').count, 2);
  assert.equal((await fetch(base + '/api/refs/nope.png/palette')).status, 404);
});

test('a measure-only reference is listed as such and import refuses its pixels', async () => {
  const id = await figure('Licence');
  const png = await bytes(`/api/d/${id}/canvas.png`);
  await upRef('licence.png', png);
  const t = await post('/api/refs', { tag: { name: 'licence.png', measureOnly: true } });
  assert.deepEqual([t.status, t.body.measureOnly], [200, true]);
  assert.equal((await get('/api/refs')).find(r => r.name === 'licence.png').measureOnly, true);
  const imp = await fetch(base + '/api/import?name=Stolen', { method: 'POST', body: png });
  assert.equal(imp.status, 403);
  assert.match((await imp.json()).error, /measure-only.*licence/);
  // the same pixels in a file with other bytes (an extra text chunk before IEND) are caught too
  const chunk = Buffer.from('00000001744558747800000000', 'hex');   // a 1-byte tEXt chunk (the decoder skips its CRC)
  const again = Buffer.concat([png.subarray(0, png.length - 12), chunk, png.subarray(png.length - 12)]);
  assert.notDeepEqual(again, png);
  assert.equal((await fetch(base + '/api/import?name=Stolen', { method: 'POST', body: again })).status, 403);
  // measuring it is still allowed
  assert.equal((await get(`/api/d/${id}/diff?ref=licence.png`)).exact, 1);
  await post('/api/refs', { tag: { name: 'licence.png', measureOnly: false } });
  assert.equal((await fetch(base + '/api/import?name=Allowed', { method: 'POST', body: png })).status, 200);
  assert.equal((await post('/api/refs', { tag: { name: 'missing.png', measureOnly: true } })).status, 404);
  const tagged = await fetch(base + '/api/refs?name=tagged.png&measureOnly=1', { method: 'POST', body: png });
  assert.equal((await tagged.json()).measureOnly, true);
});

test('frames: a copy of frame 6 of 10 lands as frame 7, and move reorders', async () => {
  await post('/api/docs', { name: 'Ten', width: 4, height: 1 });
  for (let i = 1; i < 10; i++) await post('/api/d/ten/frames', { add: true });
  for (let i = 0; i < 10; i++) await post('/api/d/ten/pixels', { pixels: [[0, 0, '#' + String(i).repeat(6)]], frame: i });
  const before = (await get('/api/d/ten/canvas')).frames.map(f => f.id);
  const r = await post('/api/d/ten/frames', { add: { after: 5, copy: true } });
  assert.equal(r.body.frame, 6);
  const c = await get('/api/d/ten/canvas');
  assert.equal(c.frames.length, 11);
  assert.deepEqual(c.frames.filter((_, i) => i !== 6).map(f => f.id), before);       // the others keep their order
  const t6 = await text('/api/d/ten/canvas.txt?frame=6&rulers=0'), t5 = await text('/api/d/ten/canvas.txt?frame=5&rulers=0');
  const rows = t => t.split('\n').filter(l => !l.startsWith('#')).join('\n');
  assert.equal(rows(t6), rows(t5));                                                               // a copy of frame 6 (index 5)
  // move the copy to the end, then back to the front
  await post('/api/d/ten/frames', { move: { from: 6, to: 10 } });
  let ids = (await get('/api/d/ten/canvas')).frames.map(f => f.id);
  assert.equal(ids[10], c.frames[6].id); assert.deepEqual(ids.slice(0, 10), before);
  await post('/api/d/ten/frames', { move: { from: 10, to: 0 } });
  ids = (await get('/api/d/ten/canvas')).frames.map(f => f.id);
  assert.equal(ids[0], c.frames[6].id); assert.deepEqual(ids.slice(1), before);
});

test('dark: a full-bleed tile has no outline family, so its base colour is not counted dark', async () => {
  const m = require('../lib/measure');
  const W = 8, H = 8, rgba = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { const grout = i % W === 0 || i < W; const c = grout ? [0x40, 0x40, 0x44] : [0x7c, 0x7c, 0x80]; rgba.set([...c, 255], i * 4); }
  const r = m.darkRule(rgba, W, H);
  assert.equal(r.rule.outline, null);
  assert.equal(r.dark.has(0x7c7c80), false);
  // a cut-out figure still finds its outline colour
  const f = new Uint8Array(W * H * 4);
  for (let y = 1; y < 7; y++) for (let x = 1; x < 7; x++) f.set([...(x === 1 || y === 1 || x === 6 || y === 6 ? [0x32, 0x22, 0x2e] : [0xe5, 0x63, 0x35]), 255], (y * W + x) * 4);
  assert.equal(m.darkRule(f, W, H).rule.outline, '#32222e');
});

// ---- projects: group sprites and maps; a project's delete never deletes a sprite ----
async function startServer(dir) {
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', '0', '--data', dir, '--size', '8x4'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise((resolve, reject) => {
    p.stdout.on('data', d => { const m = /http:\/\/[\d.]+:(\d+)/.exec(String(d)); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    p.on('exit', c => reject(new Error('server exited ' + c)));
  });
  const call = async (route, body) => {
    const r = await fetch(url + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'test', ...body }) });
    return { status: r.status, body: await r.json() };
  };
  const stop = async () => { const gone = new Promise(r => p.once('exit', r)); p.kill(); await gone; }; // saves on exit
  return { url, call, stop };
}

test('projects: create, rename, reorder; names are unique; doc entries carry project', async () => {
  const a = await post('/api/projects', { name: 'Forge characters' });
  assert.equal(a.status, 200); assert.equal(a.body.id, 'forge-characters');
  const b = await post('/api/projects', { name: 'Forge env' });
  assert.equal((await post('/api/projects', { name: 'forge ENV' })).status, 409, 'same name in another case is refused');
  assert.equal((await post('/api/projects', { name: '  ' })).status, 400);
  const r = await post('/api/projects/rename', { id: b.body.id, name: 'Forge environment' });
  assert.equal(r.body.name, 'Forge environment'); assert.equal(r.body.id, 'forge-env', 'the id stays when renamed');
  await post('/api/projects/reorder', { id: 'forge-env', to: 0 });
  let l = await get('/api/projects');
  assert.deepEqual(l.projects.map(p => p.id).slice(0, 2), ['forge-env', 'forge-characters']);
  await post('/api/projects/reorder', { ids: ['forge-characters', 'forge-env'] });
  l = await get('/api/projects');
  assert.deepEqual(l.projects.map(p => [p.id, p.order]), [['forge-characters', 0], ['forge-env', 1]]);
  assert.equal((await post('/api/projects/reorder', { ids: ['forge-env'] })).status, 400, 'a reorder must name every project');
  // new sprites land in a project by id or by name; the list and canvas carry it
  const s = await post('/api/docs', { name: 'Knight', width: 8, height: 8, project: 'forge-characters' });
  assert.equal(s.body.project, 'forge-characters');
  await post('/api/docs', { name: 'Anvil', width: 8, height: 8, project: 'Forge environment' });
  assert.equal((await post('/api/docs', { name: 'Lost', project: 'nope' })).status, 404, 'an unknown project is refused, not ignored');
  const docs = await get('/api/docs');
  assert.equal(docs.find(d => d.id === 'knight').project, 'forge-characters');
  assert.equal(docs.find(d => d.id === 'anvil').project, 'forge-env');
  assert.equal(docs.find(d => d.id === 'main').project, null, 'existing sprites start Unsorted');
  assert.equal((await get('/api/d/knight/canvas')).project, 'forge-characters');
  l = await get('/api/projects');
  assert.equal(l.projects.find(p => p.id === 'forge-characters').sprites, 1);
  assert.equal(l.unsorted.sprites, l.total.sprites - 2);
});

test('projects: filter the doc list, move many sprites and maps at once, copies keep the project', async () => {
  const fc = await get('/api/docs?project=forge-characters');
  assert.deepEqual(fc.map(d => d.id), ['knight']);
  const uns = await get('/api/docs?project=unsorted');
  assert.ok(uns.length > 0 && uns.every(d => d.project === null));
  assert.equal((await get('/api/docs?project=all')).length, (await get('/api/docs')).length);
  assert.equal((await fetch(base + '/api/docs?project=nope')).status, 404);
  // move several, with one bad id: nothing moves
  await post('/api/docs', { name: 'Mage', width: 8, height: 8 });
  await post('/api/docs', { name: 'Rogue', width: 8, height: 8 });
  const bad = await post('/api/projects/move', { project: 'forge-characters', sprites: ['mage', 'rogue', 'ghost'] });
  assert.equal(bad.status, 404);
  assert.equal((await get('/api/docs?project=forge-characters')).length, 1, 'a failed move moves nothing');
  const ok = await post('/api/projects/move', { project: 'forge-characters', sprites: ['mage', 'rogue'] });
  assert.equal(ok.body.sprites, 2);
  assert.deepEqual((await get('/api/docs?project=forge-characters')).map(d => d.id), ['knight', 'mage', 'rogue']);
  // back to Unsorted with null
  await post('/api/projects/move', { project: null, sprites: ['rogue'] });
  assert.equal((await get('/api/docs')).find(d => d.id === 'rogue').project, null);
  // maps move, filter and count the same way
  const m = await post('/api/maps', { name: 'Forge floor', width: 4, height: 4, project: 'forge-env' });
  assert.equal(m.body.project, 'forge-env');
  await post('/api/maps', { name: 'Loose map', width: 4, height: 4 });
  assert.deepEqual((await get('/api/maps?project=forge-env')).map(x => x.id), ['forge-floor']);
  await post('/api/projects/move', { project: 'forge-env', maps: ['loose-map'] });
  assert.equal((await get('/api/projects')).projects.find(p => p.id === 'forge-env').maps, 2);
  // a recoloured copy lands in its source's project unless told otherwise
  await post('/api/d/knight/palette', { colors: ['#123456'] });
  const v = await post('/api/d/knight/variant', { name: 'Knight red', map: { 0: '#aa0000' } });
  assert.equal(v.body.project, 'forge-characters');
  const v2 = await post('/api/d/knight/variant', { name: 'Knight blue', map: { 0: '#0000aa' }, project: null });
  assert.equal(v2.body.project, null);
  // import takes ?project=
  const png = Buffer.from(await (await fetch(base + '/api/d/knight/canvas.png')).arrayBuffer());
  const imp = await (await fetch(base + '/api/import?name=Knight%20import&project=forge-characters&author=t', { method: 'POST', body: png })).json();
  assert.equal(imp.project, 'forge-characters');
});

test('projects: deleting one never deletes its sprites or maps; they become Unsorted', async () => {
  const before = (await get('/api/docs')).length;
  const r = await post('/api/projects/delete', { id: 'forge-characters' });
  assert.equal(r.status, 200);
  assert.ok(r.body.unsorted.sprites >= 4);
  const docs = await get('/api/docs');
  assert.equal(docs.length, before, 'every sprite is still there');
  for (const id of ['knight', 'mage', 'knight-red']) assert.equal(docs.find(d => d.id === id).project, null);
  assert.equal((await get('/api/projects')).projects.some(p => p.id === 'forge-characters'), false);
  assert.equal((await fetch(base + '/api/docs?project=forge-characters')).status, 404);
  await new Promise(res => setTimeout(res, 450)); // past the save debounce
  const file = JSON.parse(fs.readFileSync(path.join(dataDir, 'docs', 'knight.json'), 'utf8'));
  assert.equal('project' in file, false, 'an Unsorted sprite is written without the field');
  assert.equal((await post('/api/projects/delete', { id: 'forge-characters' })).status, 404);
});

test('projects: a legacy sprite without the field loads Unsorted, keeps unknown fields, and projects survive a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-proj-'));
  try {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    // an old single-layer file (before layers, before projects) with a field this Tandem does not know
    const legacy = { id: 'old', name: 'Old', width: 2, height: 1, palette: ['#000000'], pixels: [0, -1], version: 3, futureField: { keep: true } };
    fs.writeFileSync(path.join(dir, 'docs', 'old.json'), JSON.stringify(legacy));
    let s = await startServer(dir);
    let docs = (await s.call('/api/docs')).body;
    assert.deepEqual(docs.map(d => [d.id, d.project]), [['old', null]]);
    assert.equal((await s.call('/api/d/old/canvas')).body.pixels[0], 0, 'its pixels load unchanged');
    await s.call('/api/projects', { name: 'Bench' });
    await s.call('/api/projects', { name: 'Master' });
    await s.call('/api/projects/reorder', { ids: ['master', 'bench'] });
    await s.call('/api/docs', { name: 'New one', width: 4, height: 4, project: 'bench' });
    await s.call('/api/maps', { name: 'Level', width: 4, height: 4 });
    const mv = await s.call('/api/projects/move', { project: 'bench', sprites: ['old'], maps: ['level'] });
    assert.deepEqual([mv.body.sprites, mv.body.maps], [1, 1]);
    await s.stop();
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'old.json'), 'utf8'));
    assert.equal(file.project, 'bench');
    assert.deepEqual(file.futureField, { keep: true }, 'saving keeps fields it does not know');
    assert.equal(file.version, 3);
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'projects.json'), 'utf8')).projects.length === 2);
    s = await startServer(dir);
    const l = (await s.call('/api/projects')).body;
    assert.deepEqual(l.projects.map(p => [p.id, p.name, p.sprites, p.maps]), [['master', 'Master', 0, 0], ['bench', 'Bench', 2, 1]]);
    docs = (await s.call('/api/docs?project=bench')).body;
    assert.deepEqual(docs.map(d => d.id), ['new-one', 'old']);
    assert.equal((await s.call('/api/maps?project=bench')).body[0].id, 'level');
    await s.stop();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a reference crop is saved on the sprite, sent live, and used by diff unless the call names its own', async () => {
  const id = await figure('Crop Sheet');
  await post(`/api/d/${id}/frames`, { add: { copy: true } });
  await post(`/api/d/${id}/pixels`, { pixels: [[2, 2, '#ffffff']], frame: 1 });
  await upRef('crop-sheet.png', await bytes(`/api/d/${id}/sheet.png?columns=1`));   // 6x12: frame 0 above frame 1
  assert.equal((await post(`/api/d/${id}/refs`, { crop: { name: 'crop-sheet.png', x: 0, y: 6, w: 6, h: 6 } })).status, 404, 'not attached yet');
  await post(`/api/d/${id}/refs`, { add: 'crop-sheet.png' });
  // a second browser listening to the sprite sees the crop arrive
  const ac = new AbortController();
  const live = (async () => {
    const r = await fetch(base + `/api/d/${id}/events`, { signal: ac.signal }), rd = r.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) { const { value } = await rd.read(); buf += dec.decode(value);
      for (const m of buf.matchAll(/event: reset\ndata: (.*)\n/g)) { const s = JSON.parse(m[1]); if (s.refCrops && s.refCrops['crop-sheet.png']) return s.refCrops; } }
  })();
  await new Promise(r => setTimeout(r, 100));
  const set = await post(`/api/d/${id}/refs`, { crop: { name: 'crop-sheet.png', x: 0, y: 6, w: 6, h: 6 } });
  assert.equal(set.status, 200);
  assert.deepEqual(await live, { 'crop-sheet.png': { x: 0, y: 6, w: 6, h: 6 } });
  ac.abort();
  assert.deepEqual((await get(`/api/d/${id}/canvas`)).refCrops, { 'crop-sheet.png': { x: 0, y: 6, w: 6, h: 6 } });
  assert.deepEqual(await get(`/api/d/${id}/refs`), { refs: ['crop-sheet.png'], refCrops: { 'crop-sheet.png': { x: 0, y: 6, w: 6, h: 6 } } }, 'GET refs: the same, without the pixels');
  // diff now measures the cropped part (frame 1), unless crop=none or another crop is named
  assert.equal((await get(`/api/d/${id}/diff?ref=crop-sheet.png&frame=1`)).exact, 1);
  assert.match((await get(`/api/d/${id}/diff?ref=crop-sheet.png&frame=1&crop=none`)).size.note, /Sizes differ/);
  assert.ok((await get(`/api/d/${id}/diff?ref=crop-sheet.png&frame=1&crop=0,0,6,6`)).exact < 1);
  // another sprite with the same reference keeps its own (no) crop
  const other = await figure('Crop Other');
  await post(`/api/d/${other}/refs`, { add: 'crop-sheet.png' });
  assert.deepEqual((await get(`/api/d/${other}/canvas`)).refCrops, {});
  // a crop outside the image, or not whole pixels, is refused and changes nothing
  assert.equal((await post(`/api/d/${id}/refs`, { crop: { name: 'crop-sheet.png', x: 0, y: 8, w: 6, h: 6 } })).status, 400);
  assert.equal((await post(`/api/d/${id}/refs`, { crop: { name: 'crop-sheet.png', x: 0.5, y: 0, w: 6, h: 6 } })).status, 400);
  assert.deepEqual((await get(`/api/d/${id}/canvas`)).refCrops, { 'crop-sheet.png': { x: 0, y: 6, w: 6, h: 6 } });
  // it is written to the sprite's file
  await new Promise(r => setTimeout(r, 450));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'docs', id + '.json'), 'utf8')).refCrops, { 'crop-sheet.png': { x: 0, y: 6, w: 6, h: 6 } });
  // the whole image, or just the name, clears it; detaching drops it
  await post(`/api/d/${id}/refs`, { crop: { name: 'crop-sheet.png', x: 0, y: 0, w: 6, h: 12 } });
  assert.deepEqual((await get(`/api/d/${id}/canvas`)).refCrops, {});
  await post(`/api/d/${id}/refs`, { crop: { name: 'crop-sheet.png', x: 0, y: 6, w: 6, h: 6 } });
  await post(`/api/d/${id}/refs`, { remove: 'crop-sheet.png' });
  await post(`/api/d/${id}/refs`, { add: 'crop-sheet.png' });
  assert.deepEqual((await get(`/api/d/${id}/canvas`)).refCrops, {});
});
