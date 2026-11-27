// Tile maps: every /api/m route, chunked storage on a big map, per-author undo, live ops by view,
// and the REDLINE // 1989 ASCII round trip. Its own server, so a restart can read the map back.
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
async function stop() { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; }
before(async () => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-maps-')); await start(); });
after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = async (route, body, author = 'ann') => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, ...body }) });
  return { status: r.status, body: await r.json() };
};
const get = async route => (await fetch(base + route)).json();
const text = async route => (await fetch(base + route)).text();
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'redline-test-room.txt'), 'utf8');

// A 4-tile tileset: 8x8 frames 0 floor-a, 1 floor-b, 2 floor-c (variants of "floor"), 3 wall.
let n = 0;
async function tileset() {
  const id = `ts${n++}`;
  await post('/api/docs', { name: id, width: 8, height: 8 });
  await post(`/api/d/${id}/palette`, { colors: ['#202020', '#404040', '#606060', '#a0a0a0'] });
  for (let f = 1; f < 4; f++) await post(`/api/d/${id}/frames`, { add: {} });
  for (let f = 0; f < 4; f++) await post(`/api/d/${id}/rect`, { x: 0, y: 0, w: 8, h: 8, color: f, frame: f });
  const r = await post(`/api/tilesets/${id}`, { set: [
    { tile: 0, name: 'floor a', char: '.', group: 'floor' }, { tile: 1, name: 'floor b', group: 'floor' }, { tile: 2, name: 'floor c', group: 'floor' },
    { tile: 3, name: 'wall', char: '#', flags: ['solid'] }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return id;
}
async function newMap(w = 16, h = 12, extra = {}) {
  const ts = await tileset();
  const r = await post('/api/maps', { name: `m${n++}`, width: w, height: h, tileset: ts, ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { id: r.body.id, ts, M: route => `/api/m/${r.body.id}/${route}` };
}
const cellOf = async (M, layer, x, y) => { // read one cell through the chunks route
  const j = await get(M(`chunks?x=${x}&y=${y}&w=1&h=1`)), c = j.chunks[0], lid = (await get(M('map'))).layers.find(l => l.name === layer).id;
  const r = c.layers[lid]; if (!r) return -1;
  let i = (y % j.chunk) * j.chunk + (x % j.chunk);
  for (let k = 0; k < r.length; k += 2) { if (i < r[k + 1]) return r[k]; i -= r[k + 1]; }
  return -1;
};

test('a map is made, listed, renamed and reports its tileset', async () => {
  const { id, ts, M } = await newMap(40, 30);
  const list = await get('/api/maps');
  const me = list.find(m => m.id === id);
  assert.deepEqual([me.kind, me.width, me.height, me.tileset, me.tileW, me.tileH, me.layers], ['map', 40, 30, ts, 8, 8, 3]);
  const s = await get(M('map'));
  assert.deepEqual(s.layers.map(l => [l.name, l.kind]), [['floor', 'tiles'], ['walls', 'tiles'], ['objects', 'objects']]);
  assert.equal(s.chunk, 32);
  assert.equal(s.tiles.count, 4);
  assert.deepEqual(s.tiles.tiles.map(t => t.glyph), ['.', 'a', 'b', '#'], 'tiles without a char get one');
  assert.equal((await post('/api/maps/rename', { id, name: 'Club floor 1' })).body.name, 'Club floor 1');
  assert.equal((await post('/api/maps', { name: 'x', width: 2000, height: 4 })).status, 400);
  assert.equal((await post('/api/maps', { name: 'x', width: 4, height: 4, tileset: 'nope' })).status, 404);
});

test('cells, rect and fill paint tiles by index, character or name', async () => {
  const { M } = await newMap();
  let r = await post(M('cells'), { layer: 'floor', cells: [[0, 0, 0], [1, 0, '#'], [2, 0, 'floor b']] });
  assert.equal(r.body.changed, 3);
  assert.deepEqual([await cellOf(M, 'floor', 0, 0), await cellOf(M, 'floor', 1, 0), await cellOf(M, 'floor', 2, 0)], [0, 3, 1]);
  assert.equal((await post(M('cells'), { layer: 'floor', cells: [[0, 0, 9]] })).status, 400, 'no tile 9');
  assert.equal((await post(M('cells'), { layer: 'floor', cells: [[0, 0, 'lava']] })).status, 400);
  r = await post(M('rect'), { layer: 'walls', x: 2, y: 2, w: 5, h: 4, tile: '#', outline: true });
  assert.equal(r.body.changed, 14);
  r = await post(M('fill'), { layer: 'walls', x: 4, y: 3, tile: 0 });
  assert.equal(r.body.changed, 6, 'fill stays inside the outline');
  r = await post(M('fill'), { layer: 'walls', x: 2, y: 2, tile: 1, mode: 'all' });
  assert.equal(r.body.changed, 14, 'mode all changes every wall cell on the layer');
  r = await post(M('cells'), { layer: 'walls', cells: [[2, 2, null]] });
  assert.equal(r.body.changed, 1);
  assert.equal(await cellOf(M, 'walls', 2, 2), -1);
});

test('map.txt prints the legend and rows; rows paints them back', async () => {
  const { M } = await newMap(8, 4);
  await post(M('rows'), { layer: 'floor', rows: ['........', '.#....#.', '.#....#.', '........'] });
  const t = await text(M('map.txt'));
  assert.match(t, /^\.=0 floor a/m);
  assert.match(t, /^#=3 wall \[solid\]/m);
  assert.match(t, /^1 \.#\.\.\.\.#\.$/m);
  const plain = await text(M('map.txt?rulers=0&x=1&y=1&w=3&h=2'));
  assert.ok(plain.trimEnd().endsWith('#..\n#..'), plain);
  // ' ' leaves a cell alone, '_' empties it
  await post(M('rows'), { layer: 'floor', x: 0, y: 0, rows: ['  _'] });
  assert.equal(await cellOf(M, 'floor', 2, 0), -1);
  assert.equal(await cellOf(M, 'floor', 0, 0), 0);
  const bad = await post(M('rows'), { layer: 'floor', rows: ['.Z.'] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Z/);
  // a legend maps your own characters
  await post(M('rows'), { layer: 'walls', rows: ['ww'], legend: { w: 'wall' } });
  assert.equal(await cellOf(M, 'walls', 1, 0), 3);
  // one layer only
  assert.match(await text(M('map.txt?layer=walls&rulers=0&h=1')), /\n\n## {6}\n$/);
});

test('markers: add (or from a stamp), move, set, remove; one per cell per layer', async () => {
  const { M } = await newMap(10, 10);
  let r = await post(M('markers'), { add: { x: 2, y: 3, kind: 'enemy', name: 'guard', props: { facing: 'left' } } });
  assert.equal(r.body.markers, 1);
  let s = await get(M('markers'));
  const g = s.markers[0];
  assert.deepEqual([g.x, g.y, g.kind, g.name, g.props.facing], [2, 3, 'enemy', 'guard', 'left']);
  assert.equal(g.layer, (await get(M('map'))).layers.find(l => l.kind === 'objects').id, 'markers go to the objects layer');
  await post(M('markers'), { add: { x: 5, y: 5, stamp: 'P' } });
  s = await get(M('markers'));
  assert.deepEqual(s.markers.find(m => m.char === 'P') && [s.markers.find(m => m.char === 'P').kind, s.markers.find(m => m.char === 'P').name], ['spawn', 'player']);
  assert.equal((await post(M('markers'), { add: { x: 1, y: 1, stamp: '%' } })).status, 400);
  await post(M('markers'), { move: { id: g.id, x: 5, y: 5 } });
  s = await get(M('markers'));
  assert.equal(s.markers.length, 1, 'moving onto the spawn replaced it');
  await post(M('markers'), { set: { id: g.id, name: 'boss', char: 'B' } });
  assert.equal((await get(M('markers'))).markers[0].name, 'boss');
  assert.match(await text(M('map.txt?rulers=0&y=5&h=1')), /\n {5}B {4}\n$/);
  assert.equal((await post(M('markers'), { add: { x: 99, y: 0 } })).status, 400);
  await post(M('markers'), { remove: g.id });
  assert.equal((await get(M('markers'))).markers.length, 0);
  assert.equal((await post(M('markers'), {})).status, 400);
});

test('undo and redo are per author and leave others\' later work alone', async () => {
  const { M } = await newMap(10, 10);
  await post(M('rect'), { layer: 'floor', x: 0, y: 0, w: 4, h: 1, tile: 0 }, 'ann');
  await post(M('cells'), { layer: 'floor', cells: [[1, 0, 3]] }, 'bob');   // bob paints over one of ann's cells
  await post(M('markers'), { add: { x: 3, y: 3, kind: 'pickup', name: 'pipe' } }, 'ann');
  let r = await post(M('undo'), {}, 'ann');
  assert.equal(r.body.undid, 'markers');
  assert.equal((await get(M('markers'))).markers.length, 0);
  r = await post(M('undo'), {}, 'ann');
  assert.equal(r.body.undid, 'rect');
  assert.equal(r.body.changed, 3, "bob's cell is left as he painted it");
  assert.equal(await cellOf(M, 'floor', 1, 0), 3);
  assert.equal(await cellOf(M, 'floor', 0, 0), -1);
  r = await post(M('redo'), {}, 'ann');
  assert.equal(r.body.redid, 'rect');
  assert.equal(await cellOf(M, 'floor', 0, 0), 0);
  r = await post(M('redo'), {}, 'ann');
  assert.equal(r.body.redid, 'markers');
  assert.equal((await get(M('markers'))).markers.length, 1);
  assert.equal((await post(M('undo'), {}, 'carl')).body.undid, null, 'carl has nothing to undo');
  r = await post(M('undo'), {}, 'bob');
  assert.equal(await cellOf(M, 'floor', 1, 0), 0, "bob's undo puts ann's tile back");
});

test('move and copy a block, cells and markers, as one undo step', async () => {
  const { M } = await newMap(12, 12);
  await post(M('rect'), { layer: 'walls', x: 1, y: 1, w: 2, h: 2, tile: '#' });
  await post(M('markers'), { add: { x: 1, y: 1, kind: 'prop', name: 'crate' } });
  let r = await post(M('move'), { x: 1, y: 1, w: 2, h: 2, dx: 5, dy: 0 });
  assert.equal(r.status, 200);
  assert.equal(await cellOf(M, 'walls', 1, 1), -1);
  assert.equal(await cellOf(M, 'walls', 6, 2), 3);
  assert.deepEqual((({ x, y }) => [x, y])((await get(M('markers'))).markers[0]), [6, 1]);
  r = await post(M('move'), { x: 6, y: 1, w: 2, h: 2, dx: 0, dy: 4, copy: true });
  assert.equal(await cellOf(M, 'walls', 6, 1), 3, 'copy leaves the original');
  assert.equal(await cellOf(M, 'walls', 7, 6), 3);
  assert.equal((await get(M('markers'))).markers.length, 2);
  await post(M('undo'), {}); await post(M('undo'), {});
  assert.equal(await cellOf(M, 'walls', 1, 1), 3);
  assert.equal(await cellOf(M, 'walls', 7, 6), -1);
  const ms = (await get(M('markers'))).markers;
  assert.deepEqual(ms.map(m => [m.x, m.y]), [[1, 1]]);
});

test('layers: add, rename, hide, lock, move, remove', async () => {
  const { M } = await newMap(8, 8);
  let r = await post(M('layers'), { add: { name: 'decals', kind: 'tiles', above: 'floor' } });
  const id = r.body.layer;
  assert.deepEqual(r.body.layers.map(l => l.name), ['floor', 'decals', 'walls', 'objects']);
  await post(M('layers'), { set: { id, name: 'grime', locked: true } });
  r = await post(M('cells'), { layer: 'grime', cells: [[0, 0, 0]] });
  assert.equal(r.status, 409, 'a locked layer refuses edits');
  await post(M('layers'), { set: { id, locked: false, visible: false } });
  await post(M('cells'), { layer: 'grime', cells: [[0, 0, 3]] });
  assert.equal((await text(M('map.txt?rulers=0&w=1&h=1&layer=grime'))).trimEnd().slice(-1), '#', 'map.txt with the layer named shows it');
  assert.ok(!(await text(M('map.txt?rulers=0'))).includes('#=3'), 'a hidden layer is left out of the composite');
  r = await post(M('layers'), { move: { id, to: 3 } });
  assert.equal(r.body.layers[3].name, 'grime');
  r = await post(M('layers'), { remove: id });
  assert.equal(r.body.layers.length, 3);
  assert.equal((await post(M('cells'), { layer: 'grime', cells: [[0, 0, 0]] })).status, 404);
});

test('tileset panel data: names, characters, flags, groups; characters stay unique', async () => {
  const ts = await tileset();
  const t = await get(`/api/tilesets/${ts}`);
  assert.deepEqual([t.tileW, t.tileH, t.count, t.sheet], [8, 8, 4, false]);
  assert.deepEqual(t.tiles[3], { ...t.tiles[3], name: 'wall', char: '#', flags: ['solid'] });
  const dup = await post(`/api/tilesets/${ts}`, { set: { tile: 1, char: '#' } });
  assert.equal(dup.status, 400);
  assert.equal((await post(`/api/tilesets/${ts}`, { set: { tile: 1, char: ' ' } })).status, 400);
  assert.equal((await post(`/api/tilesets/${ts}`, { set: { tile: 7 } })).status, 400);
  await post(`/api/tilesets/${ts}`, { set: { tile: 3, flags: 'solid, door' } });
  assert.deepEqual((await get(`/api/tilesets/${ts}`)).tiles[3].flags, ['solid', 'door']);
  // a sheet sprite: its tile grid cells are the tiles, frame after frame
  await post('/api/docs', { name: 'sheet', width: 16, height: 8 });
  await post('/api/d/sheet/settings', { grid: 8 });
  await post('/api/d/sheet/frames', { add: {} });
  const sh = await get('/api/tilesets/sheet');
  assert.deepEqual([sh.tileW, sh.tileH, sh.count, sh.sheet, sh.tiles[3].frame, sh.tiles[3].cell], [8, 8, 4, true, 1, 1]);
  const at = await get('/api/tilesets/sheet/tiles.json');
  assert.deepEqual([at.columns, at.width, at.height, at.tiles[3].x], [4, 32, 8, 24]);
});

test('auto-variation never puts the same variant beside itself (left or above)', async () => {
  const { M } = await newMap(30, 20);
  const r = await post(M('rect'), { layer: 'floor', x: 0, y: 0, w: 30, h: 20, tile: 0, vary: true, seed: 7 });
  assert.equal(r.status, 200);
  const rows = (await text(M('map.txt?rulers=0&layer=floor'))).trimEnd().split('\n').slice(-20);
  const seen = new Set();
  for (let y = 0; y < 20; y++) for (let x = 0; x < 30; x++) {
    const ch = rows[y][x]; seen.add(ch);
    if (x > 0) assert.notEqual(ch, rows[y][x - 1], `left neighbour at ${x},${y}`);
    if (y > 0) assert.notEqual(ch, rows[y - 1][x], `above neighbour at ${x},${y}`);
  }
  assert.deepEqual([...seen].sort(), ['.', 'a', 'b']);
  // walls have no variants: vary leaves them alone
  await post(M('rect'), { layer: 'walls', x: 0, y: 0, w: 3, h: 1, tile: '#', vary: true });
  assert.match(await text(M('map.txt?rulers=0&layer=walls&h=1')), /\n###/);
});

test('a big map is stored and sent in 32x32 chunks, and survives a restart', async () => {
  const { id, M } = await newMap(512, 512);
  await post(M('cells'), { layer: 'floor', cells: [[0, 0, 0], [511, 511, 3], [300, 40, 1]] });
  await post(M('rect'), { layer: 'walls', x: 30, y: 30, w: 4, h: 4, tile: 3 }); // straddles four chunks
  const dir = path.join(dataDir, 'maps', id);
  await new Promise(r => setTimeout(r, 450)); // saves are debounced
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['0_0.json', '0_1.json', '15_15.json', '1_0.json', '1_1.json', '9_1.json'], 'only touched chunks are on disk');
  let j = await get(M('chunks?x=480&y=480&w=32&h=32'));
  assert.equal(j.chunks.length, 1);
  assert.deepEqual([j.chunks[0].cx, j.chunks[0].cy], [15, 15]);
  j = await get(M('chunks?x=64&y=64&w=64&h=64'));
  assert.equal(j.chunks.length, 4);
  assert.ok(j.chunks.every(c => !Object.keys(c.layers).length), 'empty chunks come back empty, with their version');
  assert.equal((await get(M('chunks'))).chunks.length, 256, 'the whole 512x512 map is 16x16 chunks');
  const full = await post(M('fill'), { layer: 'objects', x: 100, y: 100, tile: 0 });
  assert.equal(full.body.changed, 512 * 512);
  assert.equal(full.body.chunks, 256);
  const mm = await fetch(base + M('minimap.png'));
  const png = Buffer.from(await mm.arrayBuffer());
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512], 'one minimap pixel per cell');
  const big = await fetch(base + M('map.png?scale=2'));
  assert.equal(big.status, 400, 'an 8192 px square picture is refused, with advice');
  assert.match((await big.json()).error, /region|tile=/);
  const small = await fetch(base + M('map.png?x=0&y=0&w=4&h=2&scale=2'));
  const sp = Buffer.from(await small.arrayBuffer());
  assert.deepEqual([sp.readUInt32BE(16), sp.readUInt32BE(20)], [64, 32]);
  const down = Buffer.from(await (await fetch(base + M('map.png?tile=1'))).arrayBuffer());
  assert.deepEqual([down.readUInt32BE(16), down.readUInt32BE(20)], [512, 512]);
  await post(M('undo'), {});
  await stop(); await start();
  assert.equal(await cellOf(M, 'floor', 511, 511), 3);
  assert.equal(await cellOf(M, 'walls', 33, 33), 3);
  assert.equal(await cellOf(M, 'objects', 100, 100), -1, 'the undone fill stays undone');
  const r = await post(M('redo'), {});
  assert.equal(r.body.changed, 512 * 512, 'redo survives the restart');
});

test('live: a client gets cells for chunks in its view, and only a "changed" note for others', async () => {
  const { M } = await newMap(128, 64);
  const ctl = new AbortController(), events = [];
  const res = await fetch(base + M('events?client=c1'), { signal: ctl.signal });
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '';
  const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); let k; while ((k = buf.indexOf('\n\n')) >= 0) { const msg = buf.slice(0, k); buf = buf.slice(k + 2); const ev = /event: (.*)/.exec(msg)?.[1]; if (ev) events.push([ev, JSON.parse(/data: (.*)/.exec(msg)[1])]); } } } catch {} })();
  await new Promise(r => setTimeout(r, 100));
  assert.equal(events[0][0], 'reset');
  assert.ok(!('cells' in events[0][1]), 'the reset carries no cells: chunks are fetched');
  await post(M('view'), { client: 'c1', x: 0, y: 0, w: 20, h: 20 }); // chunk 0,0 (+ a margin of one)
  await post(M('cells'), { layer: 'floor', cells: [[5, 5, 0]] });
  await post(M('cells'), { layer: 'floor', cells: [[100, 5, 3]] }); // chunk 3,0: out of view
  await post(M('markers'), { add: { x: 1, y: 1, kind: 'spawn' } });
  await new Promise(r => setTimeout(r, 150));
  ctl.abort(); await pump;
  const ops = events.filter(e => e[0] === 'op'), changed = events.filter(e => e[0] === 'changed'), mk = events.filter(e => e[0] === 'markers');
  assert.equal(ops.length, 1);
  assert.deepEqual(ops[0][1].chunk, [0, 0]);
  assert.equal(ops[0][1].v, 1);
  assert.deepEqual(ops[0][1].cells[0].slice(1), [5, 5, 0]);
  assert.equal(changed.length, 1);
  assert.deepEqual(changed[0][1].chunk, [3, 0]);
  assert.ok(!('cells' in changed[0][1]));
  assert.equal(mk.length, 1);
});

test('REDLINE: import the M1 test room and export it back identically', async () => {
  const r = await fetch(base + '/api/maps/import?name=Redline%20test%20room&author=ann', { method: 'POST', body: FIXTURE });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.deepEqual([j.width, j.height, j.markers], [20, 11, 3]);
  const M = route => `/api/m/${j.id}/${route}`;
  assert.equal(await text(M('redline.txt')), FIXTURE, 'byte-identical round trip');
  const s = await get(M('map'));
  assert.deepEqual(s.stamps.map(x => x.char), ['P', 'l', 'b', 'i', 'g']);
  const ms = (await get(M('markers'))).markers.map(m => `${m.char}:${m.kind}:${m.name}@${m.x},${m.y}`).sort();
  assert.deepEqual(ms, ['P:spawn:player@6,6', 'i:pickup:pistol@15,6', 'l:pickup:pipe@2,6']);
  assert.equal(await cellOf(M, 'floor', 6, 6), 0, 'the player start stands on floor, as level.gd reads it');
  assert.equal(await cellOf(M, 'walls', 0, 0), 1);
  assert.equal(await cellOf(M, 'floor', 0, 0), -1);
  assert.deepEqual(s.tiles.tiles.map(t => [t.char, t.flags]), [['.', ['floor']], ['#', ['solid']]], 'a placeholder tileset is made with REDLINE\'s two tiles');
  // edit it, and the export follows: a wall, a weapon, a hole
  await post(M('rows'), { layer: 'auto', x: 3, y: 2, rows: ['#g_'] });
  const out = (await text(M('redline.txt'))).split('\n');
  assert.equal(out[2], '#..#g ' + '.'.repeat(13) + '#');
  // ragged rows, leading spaces and no trailing newline round-trip too
  const odd = '  ###\n  #P#\n  ###';
  const k = await (await fetch(base + '/api/maps/import?name=odd', { method: 'POST', body: odd })).json();
  assert.equal(await text(`/api/m/${k.id}/redline.txt`), odd);
  // into a tileset that lacks a character: refused, saying which
  const ts = await tileset();
  const bad = await fetch(base + `/api/maps/import?name=bad&tileset=${ts}`, { method: 'POST', body: '#.~\n' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /~/);
  const good = await (await fetch(base + `/api/maps/import?name=good&tileset=${ts}`, { method: 'POST', body: FIXTURE })).json();
  assert.equal(await text(`/api/m/${good.id}/redline.txt`), FIXTURE, 'the same room on a real tileset with . and # tiles');
});

test('REDLINE: ASCII imports over an existing map, each character on its own layer', async () => {
  const { M } = await newMap(10, 6, { stamps: 'redline' });
  const r = await post(M('import'), { ascii: '###\n#P#\n###\n', x: 2, y: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await cellOf(M, 'walls', 2, 1), 3);
  assert.equal(await cellOf(M, 'floor', 3, 2), 0);
  assert.equal((await get(M('markers'))).markers[0].char, 'P');
  assert.equal((await post(M('undo'), {})).body.undid, 'rows', 'an import into a map is one undo step');
  assert.equal((await get(M('markers'))).markers.length, 0);
});

test('exports: map PNG, tiles atlas, Godot TileSet and scene', async () => {
  const { id, M } = await newMap(6, 4);
  await post(M('rows'), { layer: 'floor', rows: ['......', '......'] });
  await post(M('cells'), { layer: 'walls', cells: [[0, 0, '#'], [5, 1, '#']] });
  await post(M('markers'), { add: { x: 2, y: 1, kind: 'enemy', name: 'guard', props: { patrol: 3 } } });
  const png = Buffer.from(await (await fetch(base + M('map.png?scale=2&grid'))).arrayBuffer());
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [96, 64]);
  const atlas = Buffer.from(await (await fetch(base + M('tiles.png'))).arrayBuffer());
  assert.deepEqual([atlas.readUInt32BE(16), atlas.readUInt32BE(20)], [32, 8], '4 tiles of 8 px in a row');
  const tres = await text(M('godot-tileset.tres'));
  assert.match(tres, /^\[gd_resource type="TileSet"/);
  assert.match(tres, /texture_region_size = Vector2i\(8, 8\)/);
  assert.match(tres, /^3:0\/0\/physics_layer_0\/polygon_0\/points = PackedVector2Array\(-4, -4, 4, -4, 4, 4, -4, 4\)$/m, 'the solid wall collides');
  assert.ok(!/^0:0\/0\/physics/m.test(tres), 'floor does not');
  assert.match(tres, /^3:0\/0\/custom_data_0 = "wall"$/m);
  const tscn = await text(M(`godot.tscn?tileset=res://levels/${id}-tileset.tres`));
  assert.match(tscn, new RegExp(`path="res://levels/${id}-tileset.tres"`));
  const walls = /\[node name="walls" type="TileMapLayer"[^\]]*\]\ntile_map_data = PackedByteArray\(([^)]*)\)/.exec(tscn);
  const bytes = walls[1].split(', ').map(Number);
  assert.equal(bytes.length, 2 + 2 * 12, 'format header, then 12 bytes per cell');
  assert.deepEqual(bytes.slice(14, 26), [5, 0, 1, 0, 0, 0, 3, 0, 0, 0, 0, 0], 'cell 5,1: source 0, atlas 3,0');
  assert.match(tscn, /\[node name="enemy_guard" type="Marker2D" parent="Markers"\]\nposition = Vector2\(20, 12\)/);
  assert.match(tscn, /metadata\/patrol = 3/);
});

test('settings: resize keeps what fits, a tileset of another tile size is refused; delete goes to the trash', async () => {
  const { id, M } = await newMap(40, 40);
  await post(M('cells'), { layer: 'floor', cells: [[1, 1, 0], [35, 35, 0]] });
  await post(M('markers'), { add: { x: 36, y: 2, kind: 'pickup' } });
  let r = await post(M('settings'), { width: 34, height: 34 });
  assert.deepEqual([r.body.width, r.body.height], [34, 34]);
  assert.equal(await cellOf(M, 'floor', 1, 1), 0);
  assert.equal((await get(M('markers'))).markers.length, 0);
  await post('/api/docs', { name: 'big tiles', width: 16, height: 16 });
  assert.equal((await post(M('settings'), { tileset: 'big-tiles' })).status, 400);
  r = await post('/api/maps/delete', { id });
  assert.equal(r.status, 200);
  assert.ok(!(await get('/api/maps')).some(m => m.id === id));
  assert.ok(fs.readdirSync(path.join(dataDir, 'trash')).some(f => f.startsWith(`map-${id}-`)));
  assert.equal((await fetch(base + M('map'))).status, 404);
});
