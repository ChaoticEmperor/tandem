// Tile maps: flipped and rotated tiles (per cell, in the PNG and the Godot scene, not in REDLINE text),
// and maps that follow their tileset's frames by id when frames move or are deleted.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decodePng } = require('../lib/check');

let proc, base, dataDir;
async function start() {
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', '0', '--data', dataDir, '--size', '4x4'], { stdio: ['ignore', 'pipe', 'inherit'] });
  base = await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { const m = /http:\/\/[\d.]+:(\d+)/.exec(String(d)); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.on('exit', c => reject(new Error('server exited ' + c)));
  });
}
async function stop() { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; }
before(async () => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-turn-')); await start(); });
after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body, author = 'ann') => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, ...body }) });
  return { status: r.status, body: await r.json() };
};
const get = async route => (await fetch(base + route)).json();
const text = async route => (await fetch(base + route)).text();
const png = async route => decodePng(Buffer.from(await (await fetch(base + route)).arrayBuffer()));
const px = (im, x, y) => { const i = (y * im.width + x) * 4; return '#' + [0, 1, 2].map(k => im.rgba[i + k].toString(16).padStart(2, '0')).join(''); };

// 4 tiles of 4x4: each a dark fill with a red pixel at its top-left (0,0) and the tile's own colour at (1,0)
let n = 0;
async function tileset(w = 4, h = 4) {
  const id = `tt${n++}`;
  await post('/api/docs', { name: id, width: w, height: h });
  await post(`/api/d/${id}/palette`, { colors: ['#101010', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff'] });
  for (let f = 1; f < 4; f++) await post(`/api/d/${id}/frames`, { add: {} });
  for (let f = 0; f < 4; f++) {
    await post(`/api/d/${id}/rect`, { x: 0, y: 0, w, h, color: 0, frame: f });
    await post(`/api/d/${id}/pixels`, { pixels: [[0, 0, 1], [1, 0, 2 + f]], frame: f });
  }
  await post(`/api/tilesets/${id}`, { set: [{ tile: 0, name: 'zero', char: '.' }, { tile: 1, name: 'one', char: '#', flags: ['solid'] }, { tile: 2, name: 'two', char: '2' }, { tile: 3, name: 'three', char: '3' }] });
  return id;
}
async function newMap(w = 6, h = 4, tsArgs = []) {
  const ts = await tileset(...tsArgs);
  const r = await post('/api/maps', { name: `m${n++}`, width: w, height: h, tileset: ts });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { id: r.body.id, ts, M: route => `/api/m/${r.body.id}/${route}` };
}
const cellOf = async (M, layer, x, y) => {
  const j = await get(M(`chunks?x=${x}&y=${y}&w=1&h=1`)), c = j.chunks[0], lid = (await get(M('map'))).layers.find(l => l.name === layer).id;
  const r = c.layers[lid]; if (!r) return -1;
  let i = (y % j.chunk) * j.chunk + (x % j.chunk);
  for (let k = 0; k < r.length; k += 2) { if (i < r[k + 1]) return r[k]; i -= r[k + 1]; }
  return -1;
};
const XF = v => v >>> 24, TILE = v => v & 0xffffff;

test('a placed tile is flipped or rotated per cell; the picture shows it turned', async () => {
  const { M } = await newMap();
  await post(M('cells'), { layer: 'floor', cells: [[0, 0, 0], [1, 0, 0, 'r90'], [2, 0, 0, 'h'], [3, 0, 0, 'v'], [4, 0, 0, 'r180'], [5, 0, 0, 'r270']] });
  assert.equal(await cellOf(M, 'floor', 0, 0), 0, 'a plain cell is just its index');
  assert.deepEqual([1, 2, 3, 4, 5].map(() => 0), await Promise.all([1, 2, 3, 4, 5].map(async x => TILE(await cellOf(M, 'floor', x, 0)))));
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map(async x => XF(await cellOf(M, 'floor', x, 0)))), [5, 1, 2, 3, 6]);
  const im = await png(M('map.png?layer=floor'));
  // where the red top-left pixel lands in each 4x4 cell
  assert.equal(px(im, 0, 0), '#ff0000'); assert.equal(px(im, 1, 0), '#00ff00');
  assert.equal(px(im, 4 + 3, 0), '#ff0000', 'r90 (clockwise): top-left goes to top-right'); assert.equal(px(im, 4 + 3, 1), '#00ff00');
  assert.equal(px(im, 8 + 3, 0), '#ff0000', 'h: mirrored');
  assert.equal(px(im, 12 + 0, 3), '#ff0000', 'v: upside down');
  assert.equal(px(im, 16 + 3, 3), '#ff0000', 'r180');
  assert.equal(px(im, 20 + 0, 3), '#ff0000', 'r270: top-left goes to bottom-left'); assert.equal(px(im, 20 + 0, 2), '#00ff00');
  // rect and fill take a transform too; fill treats a turned tile as that tile
  await post(M('rect'), { layer: 'walls', x: 0, y: 2, w: 2, h: 1, tile: '#', transform: 'h' });
  assert.equal(XF(await cellOf(M, 'walls', 1, 2)), 1);
  const f = await post(M('fill'), { layer: 'floor', x: 0, y: 0, tile: '2' });
  assert.equal(f.body.changed, 6, 'every touching cell of tile 0, turned or not');
  assert.equal(await cellOf(M, 'floor', 4, 0), 2);
  // bad transforms are refused and paint nothing
  assert.equal((await post(M('cells'), { layer: 'floor', cells: [[0, 1, 0, 'spin']] })).status, 400);
  assert.equal((await post(M('cells'), { layer: 'floor', cells: [[0, 1, 0, 9]] })).status, 400);
  assert.equal(await cellOf(M, 'floor', 0, 1), -1);
});

test('turn rotates tiles already placed, composing with their own transform, as one undo step', async () => {
  const { M } = await newMap();
  await post(M('cells'), { layer: 'floor', cells: [[0, 0, 1], [1, 0, 2, 'h'], [2, 0, null]] });
  let r = await post(M('turn'), { layer: 'floor', x: 0, y: 0, w: 3, h: 1, transform: 'r90' });
  assert.equal(r.body.changed, 2, 'the empty cell is left alone');
  assert.equal(await cellOf(M, 'floor', 0, 0), 1 | (5 << 24));
  assert.equal(XF(await cellOf(M, 'floor', 1, 0)), 7, 'h then r90');
  await post(M('turn'), { layer: 'floor', x: 0, y: 0, transform: 'r90' });
  await post(M('turn'), { layer: 'floor', x: 0, y: 0, transform: 'r180' });
  assert.equal(await cellOf(M, 'floor', 0, 0), 1, 'four quarter turns are none');
  assert.equal((await post(M('undo'), {})).body.undid, 'turn');
  assert.equal(XF(await cellOf(M, 'floor', 0, 0)), 3);
  assert.equal((await post(M('turn'), { layer: 'floor', x: 0, y: 0 })).status, 400, 'a transform is needed');
  // the map text marks turned cells but keeps its characters; move carries the transform
  assert.match(await text(M('map.txt')), /cells show a flipped or rotated tile/);
  await post(M('move'), { layer: 'floor', x: 0, y: 0, w: 1, h: 1, dx: 0, dy: 2 });
  assert.equal(XF(await cellOf(M, 'floor', 0, 2)), 3);
});

test('quarter turns need square tiles; flips do not', async () => {
  const { M } = await newMap(4, 4, [4, 2]);
  const r = await post(M('cells'), { layer: 'floor', cells: [[0, 0, 0, 'r90']] });
  assert.equal(r.status, 400); assert.match(r.body.error, /square/);
  assert.equal((await post(M('cells'), { layer: 'floor', cells: [[0, 0, 0, 'r180']] })).status, 200);
});

test('Godot scene carries the transform in the alternative id; REDLINE text is unchanged by it', async () => {
  const { M } = await newMap(3, 1);
  await post(M('rows'), { layer: 'floor', rows: ['.#.'] });
  const plain = await text(M('redline.txt'));
  const tscn0 = await text(M('godot.tscn'));
  await post(M('turn'), { layer: 'floor', x: 1, y: 0, transform: 'r90' });
  assert.equal(await text(M('redline.txt')), plain, 'the ASCII has no place for a transform');
  const tscn = await text(M('godot.tscn'));
  const bytes = /\[node name="floor" type="TileMapLayer"[^\]]*\]\ntile_map_data = PackedByteArray\(([^)]*)\)/.exec(tscn)[1].split(', ').map(Number);
  assert.deepEqual(bytes.slice(2 + 12, 2 + 24), [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0x50], 'cell 1,0: atlas 1,0, alternative TRANSPOSE|FLIP_H (0x5000)');
  assert.notEqual(tscn, tscn0);
  await post(M('turn'), { layer: 'floor', x: 1, y: 0, transform: 'r270' });
  assert.equal(await text(M('godot.tscn')), tscn0, 'turned back: the same scene as before');
});

test('a map follows its tileset\'s frames when they move, and an undone delete brings its cells back', async () => {
  const { ts, M } = await newMap(4, 2);
  await post(M('cells'), { layer: 'floor', cells: [[0, 0, 0], [1, 0, 1], [2, 0, 2, 'r90'], [3, 0, 3]] });
  const before = await png(M('map.png'));
  // move frame 0 to the end: indexes shift, every cell keeps its picture, the names follow, and a page
  // watching the map is told to fetch its cells again (its copy holds the old numbers)
  const ac = new AbortController();
  const told = (async () => {
    const r = await fetch(base + M('events'), { signal: ac.signal }), rd = r.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) { const { value } = await rd.read(); buf += dec.decode(value); for (const m of buf.matchAll(/event: reset\ndata: (.*)\n/g)) if (JSON.parse(m[1]).refetch) return true; }
  })();
  await new Promise(r => setTimeout(r, 100));
  await post(`/api/d/${ts}/frames`, { move: { from: 0, to: 3 } });
  assert.equal(await told, true); ac.abort();
  assert.deepEqual(await Promise.all([0, 1, 2, 3].map(x => cellOf(M, 'floor', x, 0))), [3, 0, 1 | (5 << 24), 2]);
  assert.deepEqual(Buffer.from((await png(M('map.png'))).rgba), Buffer.from(before.rgba), 'the map looks the same');
  const tiles = (await get(`/api/tilesets/${ts}`)).tiles;
  assert.deepEqual(tiles.map(t => t.name), ['one', 'two', 'three', 'zero']);
  assert.equal(tiles[0].char, '#'); assert.deepEqual(tiles[0].flags, ['solid']);
  assert.equal(await text(M('map.txt?rulers=0')).then(t => t.trim().split('\n').pop()), '.#23', 'map.txt reads as before');
  // undo the map edit made before the move: it still means the same tiles
  await post(M('cells'), { layer: 'floor', cells: [[0, 1, 'two']] });
  assert.equal(await cellOf(M, 'floor', 0, 1), 1);
  // add a frame at the start: everything shifts by one
  await post(`/api/d/${ts}/frames`, { add: { after: -1 } });
  assert.equal(await cellOf(M, 'floor', 0, 1), 2);
  await post(`/api/d/${ts}/frames`, { remove: 0 });
  assert.equal(await cellOf(M, 'floor', 0, 1), 1);
  // delete the frame tile "two" is on: its cells empty, its name waits; undo brings both back
  await post(`/api/d/${ts}/frames`, { remove: 1 });
  assert.equal(await cellOf(M, 'floor', 2, 0), -1);
  assert.equal(await cellOf(M, 'floor', 0, 1), -1);
  assert.equal(await cellOf(M, 'floor', 3, 0), 1, 'tile "three" moved down to 1');
  assert.equal(await cellOf(M, 'floor', 1, 0), 0, '"one" is where it was');
  assert.match((await get(M('activity'))).pop().text, /2 emptied/);
  assert.equal((await get(`/api/tilesets/${ts}`)).tiles[1].name, 'three');
  await post(`/api/d/${ts}/undo`, {});
  assert.equal(await cellOf(M, 'floor', 2, 0), 1 | (5 << 24), 'the deleted frame is back, and so are its cells (still turned)');
  assert.equal(await cellOf(M, 'floor', 0, 1), 1);
  assert.equal(await cellOf(M, 'floor', 3, 0), 2);
  assert.equal((await get(`/api/tilesets/${ts}`)).tiles[1].name, 'two');
  // the map's own undo still undoes its own edit, by frame
  assert.equal((await post(M('undo'), {})).body.undid, 'cells');
  assert.equal(await cellOf(M, 'floor', 0, 1), -1);
  // and it all survives a restart
  await stop(); await start();
  assert.equal(await cellOf(M, 'floor', 2, 0), 1 | (5 << 24));
  await post(`/api/d/${ts}/frames`, { move: { from: 3, to: 0 } });
  assert.deepEqual(await Promise.all([0, 1, 2, 3].map(x => cellOf(M, 'floor', x, 0))), [0, 1, 2 | (5 << 24), 3]);
  assert.deepEqual((await get(`/api/tilesets/${ts}`)).tiles.map(t => t.name), ['zero', 'one', 'two', 'three']);
});

test('map undo and redo never write a deleted frame\'s tile: the cell waits for the frame instead', async () => {
  const { ts, M } = await newMap(4, 4);
  // undo onto a deleted frame: (1,1) was tile 3, then painted 1; frame 3 is deleted; map undo
  await post(M('cells'), { layer: 'floor', cells: [[1, 1, 3]] });
  await post(M('cells'), { layer: 'floor', cells: [[1, 1, 1]] });
  // redo onto a deleted frame: an empty walls cell painted 3, undone
  await post(M('cells'), { layer: 'walls', cells: [[2, 2, 3]] }, 'bob');
  await post(M('undo'), {}, 'bob');
  assert.equal(await cellOf(M, 'walls', 2, 2), -1);
  // an undo whose own tile is on the deleted frame: (3,3) painted 3 on empty
  await post(M('cells'), { layer: 'floor', cells: [[3, 3, 3]] }, 'cy');
  await post(`/api/d/${ts}/frames`, { remove: 3 }, 'eve');
  assert.equal(await cellOf(M, 'floor', 3, 3), -1, 'its frame is gone');
  const u = await post(M('undo'), {});
  assert.equal(u.body.undid, 'cells');
  assert.equal(await cellOf(M, 'floor', 1, 1), -1, 'empty, not tile 0');
  await post(M('redo'), {}, 'bob');
  assert.equal(await cellOf(M, 'walls', 2, 2), -1, 'empty, not tile 0');
  await post(M('undo'), {}, 'cy'); // takes (3,3) back to empty: it no longer waits for the frame
  // the frame comes back: the cells that wait for it return, (3,3) stays empty
  await post(`/api/d/${ts}/undo`, {}, 'eve');
  assert.equal(await cellOf(M, 'floor', 1, 1), 3, 'undo left it waiting for tile 3');
  assert.equal(await cellOf(M, 'walls', 2, 2), 3, 'redo left it waiting for tile 3');
  assert.equal(await cellOf(M, 'floor', 3, 3), -1);
  // nothing outside 0..count-1 or an object reached the chunks
  const j = await get(M('chunks'));
  for (const c of j.chunks) for (const r of Object.values(c.layers)) for (let k = 0; k < r.length; k += 2) assert.ok(Number.isInteger(r[k]) && (r[k] === -1 || (r[k] & 0xffffff) < 4));
});

test('rows over a turned tile with its own character keeps the turn', async () => {
  const { M } = await newMap(3, 1);
  await post(M('cells'), { layer: 'floor', cells: [[0, 0, 1, 'r90'], [1, 0, 2, 'h']] });
  const r = await post(M('rows'), { layer: 'floor', rows: ['#3'] }); // # is tile 1 (same), 3 replaces tile 2
  assert.equal(r.body.changed, 1);
  assert.equal(await cellOf(M, 'floor', 0, 0), 1 | (5 << 24), 'still turned');
  assert.equal(await cellOf(M, 'floor', 1, 0), 3, 'a new tile is painted plain');
  await post(M('rows'), { layer: 'auto', rows: ['#'] });
  assert.equal(XF(await cellOf(M, 'walls', 0, 0)), 0, 'auto moves it to walls: a different layer, painted plain');
});

test('cells waiting for a deleted frame are dropped once no undo can bring the frame back', async () => {
  const { id, ts, M } = await newMap(2, 1);
  await post(M('cells'), { layer: 'floor', cells: [[0, 0, 3], [1, 0, 0]] });
  await post(`/api/d/${ts}/frames`, { remove: 3 }, 'eve');
  await get(M('map')); await new Promise(r => setTimeout(r, 450));
  const file = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'maps', id + '.json'), 'utf8'));
  assert.equal(Object.values(file().orphans || {}).flat().length, 1, 'one cell waits');
  // 500 later edits push the frame's removal out of eve's undo history (HISTORY = 500)
  for (let i = 0; i < 500; i++) await post(`/api/d/${ts}/pixels`, { pixels: [[0, 0, i % 2 ? 1 : 2]] }, 'eve');
  await get(M('map')); await new Promise(r => setTimeout(r, 450));
  assert.equal(file().orphans, undefined, 'nothing waits for a frame that cannot come back');
});

test('a redone frame delete and a redone frame add still bring their cells back', async () => {
  // delete, undo, redo, undo: the cells return each time the frame does
  const { ts, M } = await newMap(4, 2);
  await post(M('rect'), { layer: 'walls', x: 0, y: 0, w: 4, h: 1, tile: 3 });
  const walls = async () => Promise.all([0, 1, 2, 3].map(x => cellOf(M, 'walls', x, 0)));
  await post(`/api/d/${ts}/frames`, { remove: 3 }, 'eve');
  assert.deepEqual(await walls(), [-1, -1, -1, -1]);
  await post(`/api/d/${ts}/undo`, {}, 'eve');
  assert.deepEqual(await walls(), [3, 3, 3, 3]);
  await post(`/api/d/${ts}/redo`, {}, 'eve');
  await new Promise(r => setTimeout(r, 50)); // let the deferred prune run: it must keep them
  assert.deepEqual(await walls(), [-1, -1, -1, -1]);
  await post(`/api/d/${ts}/undo`, {}, 'eve');
  assert.deepEqual(await walls(), [3, 3, 3, 3], 'back after the redo too');
  // add a frame, paint its tile, undo the add, redo it: the cell returns
  await post(`/api/d/${ts}/frames`, { add: {} }, 'eve');
  await post(M('cells'), { layer: 'walls', cells: [[0, 1, 4]] });
  assert.equal(await cellOf(M, 'walls', 0, 1), 4);
  await post(`/api/d/${ts}/undo`, {}, 'eve');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(await cellOf(M, 'walls', 0, 1), -1);
  await post(`/api/d/${ts}/redo`, {}, 'eve');
  assert.equal(await cellOf(M, 'walls', 0, 1), 4, 'the added frame is back, and its cell with it');
});

test('deleting a frame used in 160,000 cells takes well under a second', async () => {
  const { ts, M } = await newMap(400, 400);
  await post(M('rect'), { layer: 'floor', x: 0, y: 0, w: 400, h: 400, tile: 3 });
  const t0 = Date.now();
  const r = await post(`/api/d/${ts}/frames`, { remove: 3 }, 'eve');
  const ms = Date.now() - t0;
  assert.equal(r.status, 200);
  assert.equal(await cellOf(M, 'floor', 399, 399), -1);
  assert.ok(ms < 1000, `took ${ms} ms`);
  const t1 = Date.now();
  await post(`/api/d/${ts}/undo`, {}, 'eve');
  assert.ok(Date.now() - t1 < 1000, `undo took ${Date.now() - t1} ms`);
  assert.equal(await cellOf(M, 'floor', 399, 399), 3);
});
