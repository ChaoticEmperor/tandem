// Tile maps: levels painted with tiles from a tileset sprite, edited live by people and agents.
//
// A map is width x height cells (up to 1024 x 1024) in several layers (floor, walls, objects).
// A cell holds a tile index into its tileset, or -1 for empty. Objects layers also hold markers
// (a spawn, an enemy, a pickup) at cells. Cells are stored in 32 x 32 chunks, in memory and on
// disk, so a big map loads, saves and syncs only the chunks that are used or looked at.
//
// A tileset is an ordinary sprite. Its tiles are its frames when the sprite is one tile big, or the
// cells of its tile grid (left to right, then down, frame after frame) when it is a sheet. Each tile
// can carry a name, a character (for the ASCII views and the REDLINE format), flags (solid, door …)
// and a group: tiles sharing a group are variants of each other, for auto-variation.
//
// Disk layout under <data>/maps:
//   <id>.json             the map: size, layers, markers, stamps, activity
//   <id>.history.json     undo and redo, so a restart keeps them
//   <id>/<cx>_<cy>.json   one chunk: {v, layers: {layerId: [tile, run, tile, run, ...]}}
// and under <data>/tilesets/<spriteId>.json the tile names, characters, flags and groups.
'use strict';
const fs = require('fs');
const path = require('path');

const CHUNK = 32, CELLS = CHUNK * CHUNK;
const MAX_MAP = 1024, MAX_LAYERS = 16, HISTORY = 300, HISTORY_CELLS = 400_000, EMPTY = -1;
const MAX_MARKERS = 5000, MAX_CHUNKS_PER_GET = 1100, MAX_PNG_PIXELS = 64e6;
const KINDS = ['spawn', 'enemy', 'pickup', 'door', 'prop', 'exit', 'trigger', 'other'];
const KIND_CHAR = { spawn: 'S', enemy: 'E', pickup: '*', door: 'D', prop: 'o', exit: 'X', trigger: '!', other: '?' };
const KIND_COLOUR = { spawn: [47, 181, 90], enemy: [216, 58, 49], pickup: [242, 193, 78], door: [58, 110, 165], prop: [123, 79, 163], exit: [232, 97, 140], trigger: [224, 138, 76], other: [160, 160, 160] };
// characters for tiles that have none of their own, in index order (after the ones in use)
const AUTO_GLYPHS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
// REDLINE // 1989 (scripts/level.gd): '#' wall, '.' floor, 'P' player start on floor, and weapons
// lying on the floor. M4 adds doors, glass, props, pickups and spawns: add stamps for those.
const REDLINE_STAMPS = [
  { char: 'P', kind: 'spawn', name: 'player' },
  { char: 'l', kind: 'pickup', name: 'pipe' },
  { char: 'b', kind: 'pickup', name: 'bat' },
  { char: 'i', kind: 'pickup', name: 'pistol' },
  { char: 'g', kind: 'pickup', name: 'shotgun' },
];
const DEFAULT_STAMPS = [
  { char: 'P', kind: 'spawn', name: 'player' },
  { char: 'E', kind: 'enemy', name: 'enemy' },
  { char: '*', kind: 'pickup', name: 'pickup' },
  { char: 'D', kind: 'door', name: 'door' },
];
const DEFAULT_LAYERS = [['floor', 'tiles'], ['walls', 'tiles'], ['objects', 'objects']];
// A placed tile can be flipped and rotated. The cell keeps it in three bits above the tile index:
// value = tile | xf << 24, xf = H (1, mirror left-right) | V (2, upside down) | T (4, swap x and y,
// square tiles only), the same three flags as Godot 4's TileSetAtlasSource transform bits. A cell
// painted the plain way is just its index, so maps that never turn a tile store what they always did.
// Drawing: for each pixel (x, y) of the cell, a = H ? w-1-x : x, b = V ? h-1-y : y, and the tile's
// pixel is (b, a) with T, else (a, b). So r90 (clockwise) = T|H, r180 = H|V, r270 = T|V.
const XF_SHIFT = 24, TILE_MASK = (1 << XF_SHIFT) - 1, XF_H = 1, XF_V = 2, XF_T = 4;
const tileOf = v => (v === EMPTY ? EMPTY : v & TILE_MASK);
const xfOf = v => (v === EMPTY ? 0 : (v >>> XF_SHIFT) & 7);
const withXf = (t, xf) => (t === EMPTY || !xf ? t : t | (xf << XF_SHIFT));
const xfSrc = (xf, x, y, w, h) => { const a = xf & XF_H ? w - 1 - x : x, b = xf & XF_V ? h - 1 - y : y; return xf & XF_T ? [b, a] : [a, b]; };
// xf after applying `then` to a tile already turned by `first` (worked out on a 3x3 probe)
function xfThen(first, then) {
  const probe = xf => { const out = []; for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) out.push(xfSrc(xf, x, y, 3, 3).join()); return out; };
  const want = []; for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) { const [ax, ay] = xfSrc(then, x, y, 3, 3); want.push(xfSrc(first, ax, ay, 3, 3).join()); }
  for (let c = 0; c < 8; c++) if (probe(c).join('|') === want.join('|')) return c;
  return 0;
}
const XF_WORDS = { none: 0, h: XF_H, v: XF_V, t: XF_T, hv: XF_H | XF_V, r0: 0, r90: XF_T | XF_H, r180: XF_H | XF_V, r270: XF_T | XF_V };
const XF_NAMES = ['none', 'h', 'v', 'r180', 't', 'r90', 'r270', 'r90h'];

function create(deps) {
  const { DATA, httpError, encodePng, send, readJson, readBody, authorOf, newId, sse } = deps;
  const MAPS = path.join(DATA, 'maps'), TILESETS = path.join(DATA, 'tilesets');
  const maps = new Map();
  const tilesetMeta = new Map(); // spriteId -> {tiles: {index: {name, char, flags, group}}}

  // ---------- tilesets ----------
  function sprite(id) {
    const s = id && deps.getSprite(id);
    if (!s) throw httpError(404, `No sprite called "${id}" to use as a tileset. GET /api/docs lists them.`);
    return s;
  }
  // tile size and count of a sprite: a sheet (grid smaller than the sprite) gives its grid cells
  function geometry(s) {
    const g = s.grid;
    if (g >= 2 && (s.width > g || s.height > g) && s.width % g === 0 && s.height % g === 0) {
      const cols = s.width / g, rows = s.height / g;
      return { tileW: g, tileH: g, cols, rows, perFrame: cols * rows, count: cols * rows * s.frames.length, sheet: true };
    }
    return { tileW: s.width, tileH: s.height, cols: 1, rows: 1, perFrame: 1, count: s.frames.length, sheet: false };
  }
  function metaOf(spriteId) {
    if (!tilesetMeta.has(spriteId)) {
      let m = { tiles: {} };
      try { m = JSON.parse(fs.readFileSync(path.join(TILESETS, spriteId + '.json'), 'utf8')); if (!m.tiles) m.tiles = {}; } catch {}
      tilesetMeta.set(spriteId, m);
    }
    return tilesetMeta.get(spriteId);
  }
  function saveMeta(spriteId) {
    fs.mkdirSync(TILESETS, { recursive: true });
    const f = path.join(TILESETS, spriteId + '.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(metaOf(spriteId), null, 1)); fs.renameSync(f + '.tmp', f);
  }
  // Every tile of a tileset with its meta and the character the text views use for it.
  // reserved: characters the auto glyphs must not take (a map's stamp characters).
  function tilesOf(spriteId, reserved = []) {
    const s = sprite(spriteId); followMeta(s);
    const geo = geometry(s), meta = metaOf(spriteId).tiles;
    const used = new Set([...Object.values(meta).map(t => t.char).filter(Boolean), ...reserved]);
    const pool = [...AUTO_GLYPHS].filter(ch => !used.has(ch));
    const tiles = [];
    for (let i = 0; i < geo.count; i++) {
      const m = meta[i] || {};
      tiles.push({ index: i, name: m.name || null, char: m.char || null, flags: m.flags || [], group: m.group || null,
        glyph: m.char || pool.shift() || null, frame: Math.floor(i / geo.perFrame), cell: i % geo.perFrame });
    }
    return { sprite: s.id, name: s.name, version: s.version, ...geo, tiles };
  }
  function tilesetOp(spriteId, b) {
    const ts = tilesOf(spriteId), meta = metaOf(spriteId).tiles;
    const sets = Array.isArray(b.set) ? b.set : b.set ? [b.set] : [];
    if (!sets.length) throw httpError(400, 'tiles takes {"set": {"tile", "name"?, "char"?, "flags"?, "group"?}} or a list of them.');
    const next = JSON.parse(JSON.stringify(meta)); // checked whole before any change
    for (const st of sets) {
      const i = Number(st.tile ?? st.index);
      if (!Number.isInteger(i) || i < 0 || i >= ts.count) throw httpError(400, `No tile ${JSON.stringify(st.tile ?? st.index)}: this tileset has ${ts.count} (0 to ${ts.count - 1}).`);
      const t = { ...(next[i] || {}) };
      if (st.name !== undefined) { const n = String(st.name ?? '').trim().slice(0, 40); if (n) t.name = n; else delete t.name; }
      if (st.char !== undefined) {
        const c = st.char === null ? '' : String(st.char);
        if (c && ([...c].length !== 1 || c === ' ' || c === '_')) throw httpError(400, 'A tile character is one character, not a space or "_" (those mean empty and clear).');
        if (c) t.char = c; else delete t.char;
      }
      if (st.flags !== undefined) {
        const f = (Array.isArray(st.flags) ? st.flags : String(st.flags || '').split(/[\s,]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean);
        if (f.some(x => !/^[a-z][a-z0-9-]{0,19}$/.test(x)) || f.length > 12) throw httpError(400, 'flags are up to 12 short words (letters, digits, -), e.g. ["solid", "door"].');
        if (f.length) t.flags = [...new Set(f)]; else delete t.flags;
      }
      if (st.group !== undefined) { const g = String(st.group ?? '').trim().toLowerCase().slice(0, 30); if (g) t.group = g; else delete t.group; }
      if (Object.keys(t).length) next[i] = t; else delete next[i];
    }
    const chars = Object.entries(next).filter(([, t]) => t.char).map(([i, t]) => [t.char, i]);
    const dup = chars.find(([c], k) => chars.findIndex(([d]) => d === c) !== k);
    if (dup) throw httpError(400, `Two tiles would share the character "${dup[0]}". Each tile's character must be its own.`);
    metaOf(spriteId).tiles = next;
    saveMeta(spriteId);
    for (const m of maps.values()) if (m.tileset === spriteId) broadcast(m, 'tileset', tilesFor(m));
    return tilesOf(spriteId);
  }
  const tilesFor = map => tilesOf(map.tileset, map.stamps.map(st => st.char));
  // A tile reference: index, a tile's character, its name, or null / -1 / "" for empty.
  function tileRef(map, v) {
    if (v === null || v === undefined || v === -1 || v === '' || v === 'empty') return EMPTY;
    if (!map.tileset) throw httpError(400, 'This map has no tileset yet: POST settings {"tileset": "<sprite id>"} first.');
    const ts = tilesFor(map);
    if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < 0 || v >= ts.count) throw httpError(400, `No tile ${v}: the tileset "${ts.sprite}" has ${ts.count} (0 to ${ts.count - 1}).`);
      return v;
    }
    const s = String(v);
    if (/^\d+$/.test(s)) return tileRef(map, Number(s));
    const t = ts.tiles.find(x => x.char === s) || ts.tiles.find(x => x.glyph === s) || ts.tiles.find(x => x.name && x.name.toLowerCase() === s.toLowerCase());
    if (!t) throw httpError(400, `No tile "${s}" in the tileset "${ts.sprite}": give a tile index, its character or its name (GET map lists them).`);
    return t.index;
  }

  // A transform: 0-7 (the bits above), or words applied left to right: "r90", "r180", "r270"
  // (clockwise), "h" (mirror left-right), "v" (upside down), "t", "none"; e.g. "r90 h".
  function xfRef(map, v) {
    if (v === undefined || v === null || v === '' || v === 0) return 0;
    let xf;
    if (Number.isInteger(v) && v >= 0 && v <= 7) xf = v;
    else if (typeof v === 'string' && /^[0-7]$/.test(v.trim())) xf = Number(v.trim());
    else if (typeof v === 'string') {
      const words = v.toLowerCase().split(/[\s,+]+/).filter(Boolean);
      if (!words.length || words.some(w => !(w in XF_WORDS))) throw httpError(400, `A transform is 0-7 or words: r90, r180, r270 (clockwise), h (mirror), v (upside down), t, none; not ${JSON.stringify(v)}.`);
      xf = words.reduce((acc, w) => xfThen(acc, XF_WORDS[w]), 0);
    } else throw httpError(400, 'A transform is 0-7 or words: r90, r180, r270 (clockwise), h, v, t, none.');
    if (xf & XF_T) { const s = map.tileset && deps.getSprite(map.tileset), g = s && geometry(s); if (g && g.tileW !== g.tileH) throw httpError(400, `The tiles of "${s.id}" are ${g.tileW}x${g.tileH}: only square tiles turn a quarter. Flip them (h, v, r180) instead.`); }
    return xf;
  }

  // Pixels of tiles, for the PNG views. Cached per sprite version.
  const tileCache = new Map(); // spriteId -> {version, px: [Uint8ClampedArray], avg: [[r, g, b, a]]}
  function tilePixels(spriteId) {
    const s = deps.getSprite(spriteId);
    if (!s) return null;
    const hit = tileCache.get(spriteId);
    if (hit && hit.version === s.version) return hit;
    const geo = geometry(s), px = [], avg = [];
    const frames = s.frames.map(f => deps.rgbaFrame(s, f, { drafts: false }));
    for (let i = 0; i < geo.count; i++) {
      const fr = frames[Math.floor(i / geo.perFrame)], c = i % geo.perFrame, ox = (c % geo.cols) * geo.tileW, oy = Math.floor(c / geo.cols) * geo.tileH;
      const out = new Uint8ClampedArray(geo.tileW * geo.tileH * 4);
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = 0; y < geo.tileH; y++) for (let x = 0; x < geo.tileW; x++) {
        const si = ((oy + y) * s.width + ox + x) * 4, di = (y * geo.tileW + x) * 4;
        out[di] = fr[si]; out[di + 1] = fr[si + 1]; out[di + 2] = fr[si + 2]; out[di + 3] = fr[si + 3];
        if (fr[si + 3] > 127) { r += fr[si]; g += fr[si + 1]; b += fr[si + 2]; n++; }
      }
      px.push(out); avg.push(n ? [r / n, g / n, b / n, 255] : [0, 0, 0, 0]);
    }
    const entry = { version: s.version, geo, px, avg };
    tileCache.set(spriteId, entry);
    return entry;
  }

  // ---------- maps on disk ----------
  const okey = (lid, x, y) => `${lid},${x},${y}`;
  function orphansFrom(src) {
    const out = new Map();
    if (src && typeof src === 'object') for (const [id, l] of Object.entries(src)) {
      if (!Array.isArray(l)) continue;
      const mm = new Map();
      for (const r of l) if (Array.isArray(r) && r.length >= 5) mm.set(okey(r[0], r[1], r[2]), r);
      if (mm.size) out.set(id, mm);
    }
    return out;
  }
  function slug(name) {
    const base = String(name || 'map').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'map';
    let id = base, n = 2;
    while (maps.has(id)) id = `${base}-${n++}`;
    return id;
  }
  function checkSize(w, h) {
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > MAX_MAP || h > MAX_MAP)
      throw httpError(400, `A map is 1 to ${MAX_MAP} tiles on each side, in whole numbers.`);
  }
  const MAP_FIELDS = ['id', 'name', 'width', 'height', 'tileset', 'layers', 'markers', 'stamps', 'version', 'updatedAt', 'activity', 'source', 'chunk', 'project', 'frames', 'orphans'];
  function makeMap(src) {
    const { id, name, width, height, tileset, layers, markers, stamps, version, updatedAt, activity, source, project, frames, orphans } = src;
    checkSize(width, height);
    const extra = {}; // fields this Tandem does not know are kept and written back
    for (const [k, v] of Object.entries(src)) if (!MAP_FIELDS.includes(k)) extra[k] = v;
    const map = {
      project: typeof project === 'string' && project ? project : null, extra,
      id, name: String(name || id).slice(0, 60), width, height, tileset: tileset || null,
      layers: layers && layers.length ? layers : DEFAULT_LAYERS.map(([n, kind], i) => ({ id: `ml${i + 1}`, name: n, kind, visible: true, locked: false })),
      markers: Array.isArray(markers) ? markers : [], stamps: Array.isArray(stamps) ? stamps : DEFAULT_STAMPS.map(s => ({ ...s })),
      version: version || 0, updatedAt: updatedAt || Date.now(), activity: Array.isArray(activity) ? activity.slice(-60) : [], source: source || null,
      frames: frames && Array.isArray(frames.ids) ? frames : null, orphans: orphansFrom(orphans), orphanN: 0,
      chunks: new Map(), dirty: new Set(), history: [], redo: new Map(), seq: 0, clients: new Map(), presence: new Map(), saveTimer: null,
    };
    for (const mm of map.orphans.values()) map.orphanN += mm.size;
    if (!map.frames && map.tileset) { const ts = deps.getSprite(map.tileset); if (ts) map.frames = frameShape(ts); }
    maps.set(id, map);
    return map;
  }
  const chunkFile = (map, key) => path.join(MAPS, map.id, key.replace(',', '_') + '.json');
  function rle(c) { const out = []; for (let i = 0; i < c.length;) { let j = i; while (j < c.length && c[j] === c[i]) j++; out.push(c[i], j - i); i = j; } return out; }
  function unrle(r, n) { const out = new Int32Array(n).fill(EMPTY); let k = 0; for (let i = 0; i < r.length; i += 2) for (let m = 0; m < r[i + 1] && k < n; m++) out[k++] = r[i]; return out; }
  // A chunk, read from disk the first time it is needed. With create, a missing one is made.
  function chunk(map, cx, cy, create) {
    const key = `${cx},${cy}`;
    let c = map.chunks.get(key);
    if (c === undefined) {
      c = null;
      try {
        const j = JSON.parse(fs.readFileSync(chunkFile(map, key), 'utf8'));
        c = { v: j.v || 0, layers: {} };
        for (const [lid, r] of Object.entries(j.layers || {})) if (map.layers.some(l => l.id === lid)) c.layers[lid] = unrle(r, CELLS);
      } catch {}
      map.chunks.set(key, c);
    }
    if (!c && create) { c = { v: 0, layers: {} }; map.chunks.set(key, c); }
    return c;
  }
  function getCell(map, lid, x, y) {
    if (x < 0 || y < 0 || x >= map.width || y >= map.height) return EMPTY;
    const c = chunk(map, Math.floor(x / CHUNK), Math.floor(y / CHUNK), false);
    const a = c && c.layers[lid];
    return a ? a[(y % CHUNK) * CHUNK + (x % CHUNK)] : EMPTY;
  }
  function setCell(map, lid, x, y, v) { // returns the value before
    const cx = Math.floor(x / CHUNK), cy = Math.floor(y / CHUNK);
    const c = chunk(map, cx, cy, v !== EMPTY);
    if (!c) return EMPTY;
    let a = c.layers[lid];
    if (!a) { if (v === EMPTY) return EMPTY; a = c.layers[lid] = new Int32Array(CELLS).fill(EMPTY); }
    const i = (y % CHUNK) * CHUNK + (x % CHUNK), before = a[i];
    a[i] = v;
    map.dirty.add(`${cx},${cy}`);
    return before;
  }
  function save(map) { clearTimeout(map.saveTimer); map.saveTimer = setTimeout(() => writeNow(map), 300); }
  function writeNow(map) {
    clearTimeout(map.saveTimer); map.saveTimer = null;
    fs.mkdirSync(path.join(MAPS, map.id), { recursive: true });
    for (const key of map.dirty) {
      const c = map.chunks.get(key), f = chunkFile(map, key);
      const layers = c ? Object.fromEntries(Object.entries(c.layers).filter(([, a]) => a.some(v => v !== EMPTY)).map(([lid, a]) => [lid, rle(Array.from(a))])) : {};
      if (!Object.keys(layers).length) { fs.rmSync(f, { force: true }); continue; }
      fs.writeFileSync(f + '.tmp', JSON.stringify({ v: c.v, layers })); fs.renameSync(f + '.tmp', f);
    }
    map.dirty.clear();
    // history: the newest steps up to a budget of cells, so a few huge fills cannot bloat the file
    let total = 0; const keep = [];
    for (let k = map.history.length - 1; k >= 0; k--) { total += map.history[k].cells.length; if (total > HISTORY_CELLS) break; keep.unshift(map.history[k]); }
    const hf = path.join(MAPS, map.id + '.history.json');
    fs.writeFileSync(hf + '.tmp', JSON.stringify({ history: keep, redo: Object.fromEntries(map.redo), seq: map.seq })); fs.renameSync(hf + '.tmp', hf);
    const { id, name, width, height, tileset, layers, markers, stamps, version, updatedAt, activity, source, frames } = map;
    const f = path.join(MAPS, map.id + '.json');
    const orphans = map.orphans.size ? { orphans: Object.fromEntries([...map.orphans].map(([id, mm]) => [id, [...mm.values()]])) } : {};
    fs.writeFileSync(f + '.tmp', JSON.stringify({ ...map.extra, id, name, width, height, tileset, layers, markers, stamps, version, updatedAt, activity, source, chunk: CHUNK, ...(frames ? { frames } : {}), ...orphans, ...(map.project ? { project: map.project } : {}) }));
    fs.renameSync(f + '.tmp', f);
  }
  function loadAll() {
    fs.mkdirSync(MAPS, { recursive: true });
    for (const f of fs.readdirSync(MAPS)) {
      if (!f.endsWith('.json') || f.endsWith('.history.json')) continue;
      try {
        const map = makeMap(JSON.parse(fs.readFileSync(path.join(MAPS, f), 'utf8')));
        try {
          const h = JSON.parse(fs.readFileSync(path.join(MAPS, map.id + '.history.json'), 'utf8'));
          map.history = Array.isArray(h.history) ? h.history : [];
          map.redo = new Map(Object.entries(h.redo || {}));
          map.seq = Number.isInteger(h.seq) ? h.seq : 0;
        } catch {}
      } catch (e) { console.error(`skipped map ${f}: ${e.message}`); }
    }
  }
  function flushAll() { for (const m of maps.values()) if (m.saveTimer || m.dirty.size) { try { writeNow(m); } catch (e) { console.error(`could not save map ${m.id}: ${e.message}`); } } }
  // projects (lib/projects.js): a map names its own, like a sprite; one no longer listed counts as Unsorted
  const projectOf = m => (m.project && deps.hasProject(m.project) ? m.project : null);
  const projectsOf = () => [...maps.values()].map(projectOf);
  function checkIds(ids) { for (const id of ids) getMap(id); }
  function setProject(ids, project) {
    const list = [...new Set(ids)].map(getMap);
    for (const m of list) if (m.project !== project) { m.project = project; save(m); }
    return list.length;
  }
  function clearProject(project) {
    let n = 0;
    for (const m of maps.values()) if (m.project === project) { m.project = null; save(m); n++; }
    return n;
  }
  function list(filter) { // filter: undefined for all, null for Unsorted, else a project id
    return [...maps.values()].filter(m => filter === undefined || projectOf(m) === filter).sort((a, b) => a.name.localeCompare(b.name)).map(m => {
      const s = m.tileset && deps.getSprite(m.tileset), geo = s ? geometry(s) : null;
      return { id: m.id, kind: 'map', name: m.name, width: m.width, height: m.height, tileset: m.tileset, tileW: geo?.tileW ?? null, tileH: geo?.tileH ?? null,
        layers: m.layers.length, markers: m.markers.length, version: m.version, updatedAt: m.updatedAt, project: projectOf(m) };
    });
  }
  function getMap(id) {
    const m = maps.get(id);
    if (!m) throw httpError(404, `No map called "${id}". GET /api/maps lists them.`);
    followFrames(m);
    return m;
  }

  // ---------- following the tileset's frames ----------
  // A cell stores a tile index, and a tile is a frame of the tileset (or a grid cell of a frame). So
  // when the sprite's frames are moved, added or deleted, each map using it is renumbered to keep
  // every cell on the same frame by its id; the tile names, characters and flags follow the same way.
  // Cells whose frame was deleted are emptied and remembered (orphans, by frame id): if that frame
  // comes back (an undo), they return to the cells that are still empty. Each map keeps the frame
  // order it was last numbered against (frames: {ids, per}); with none, the current order is taken.
  const frameShape = s => ({ ids: s.frames.map(f => f.id), per: geometry(s).perFrame });
  const sameShape = (a, b) => a && b && a.per === b.per && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
  // old index -> new index (EMPTY if its frame is gone), from shape a to shape b
  function renumber(a, b) {
    const pos = new Map(b.ids.map((id, i) => [id, i]));
    return t => {
      if (t === EMPTY) return EMPTY;
      const i = tileOf(t), f = Math.floor(i / a.per), id = a.ids[f];
      if (id === undefined) return t;
      const nf = pos.get(id);
      return nf === undefined ? EMPTY : withXf(nf * a.per + (i % a.per), xfOf(t));
    };
  }
  // Waiting cells: map.orphans is frame id -> Map("lid,x,y" -> [lid, x, y, cell, xf]), with a running
  // count (map.orphanN), so adding, finding and dropping one is O(1) however many wait. On disk it is
  // {frameId: [[lid, x, y, cell, xf], ...]}.
  const MAX_ORPHANS = 200_000; // cells waiting for deleted frames, across the whole map
  const isOrphan = v => !!v && typeof v === 'object';
  const orphanCount = map => map.orphanN;
  const orphanAt = (map, id, lid, x, y) => !!(map.orphans.get(id) && map.orphans.get(id).has(okey(lid, x, y)));
  function dropOrphan(map, id, lid, x, y) {
    const mm = map.orphans.get(id); if (!mm) return;
    if (mm.delete(okey(lid, x, y))) map.orphanN--;
    if (!mm.size) map.orphans.delete(id);
  }
  function addOrphan(map, id, rec) {
    let mm = map.orphans.get(id);
    const k = okey(rec[0], rec[1], rec[2]);
    if (!(mm && mm.has(k))) { if (map.orphanN >= MAX_ORPHANS) return false; map.orphanN++; }
    if (!mm) map.orphans.set(id, (mm = new Map()));
    mm.set(k, rec);
    return true;
  }
  function dropFrameOrphans(map, id) { const mm = map.orphans.get(id); if (mm) { map.orphanN -= mm.size; map.orphans.delete(id); } }
  // A deleted frame's cells wait only while an undo or redo on the tileset sprite can still bring it
  // back: a step for it that keeps the frame (a removal, or an add that was undone), in the sprite's
  // history or redo (trimSnapshots drops old frames).
  function restorable(s, id) {
    const has = e => e && e.kind === 'frames' && (e.steps || []).some(st => (st.t === 'remove' || st.t === 'add') && st.id === id && st.frame);
    return s.history.some(has) || [...s.redo.values()].some(st => st.some(has));
  }
  function pruneOrphans(map, s) {
    let n = 0;
    for (const id of [...map.orphans.keys()]) if (!s.frames.some(f => f.id === id) && !restorable(s, id)) { n += map.orphans.get(id).size; dropFrameOrphans(map, id); }
    return n;
  }
  // Pruning waits until the sprite's undo or redo has finished: the server reports a frame change while
  // the step is still off both stacks, so checking then would drop the cells an undo is about to need.
  function schedulePrune(map) {
    if (map.pruneQueued || !map.orphans.size) return;
    map.pruneQueued = true;
    setImmediate(() => {
      map.pruneQueued = false;
      const s = map.tileset && deps.getSprite(map.tileset);
      if (s && maps.get(map.id) === map && pruneOrphans(map, s)) save(map);
    });
  }
  function followFrames(map, author) {
    const s = map.tileset && deps.getSprite(map.tileset);
    if (!s) return false;
    const now = frameShape(s);
    if (!map.frames) { map.frames = now; save(map); return false; }
    if (sameShape(map.frames, now)) { schedulePrune(map); return false; }
    const was = map.frames;
    map.frames = now;
    if (was.per !== now.per) { save(map); return false; } // the tile grid changed: indexes mean something else now
    const re = renumber(was, now), gone = new Set(was.ids.filter(id => !now.ids.includes(id))), back = now.ids.filter(id => map.orphans.has(id));
    let moved = 0, lost = 0, restored = 0;
    for (const [key] of allChunkKeys(map)) {
      const [cx, cy] = key.split(',').map(Number), c = chunk(map, cx, cy, false);
      if (!c) continue;
      let touched = false;
      for (const [lid, a] of Object.entries(c.layers)) for (let i = 0; i < CELLS; i++) {
        const v = a[i]; if (v === EMPTY) continue;
        const nv = re(v);
        if (nv === v) continue;
        touched = true;
        if (nv === EMPTY) {
          const t = tileOf(v), id = was.ids[Math.floor(t / was.per)];
          addOrphan(map, id, [lid, cx * CHUNK + (i % CHUNK), cy * CHUNK + Math.floor(i / CHUNK), t % was.per, xfOf(v)]);
          lost++;
        } else moved++;
        a[i] = nv;
      }
      if (touched) { c.v++; map.dirty.add(key); }
    }
    for (const id of back) { // a deleted frame is back: its cells return where nothing was painted since
      const nf = now.ids.indexOf(id);
      for (const [lid, x, y, cell, xf] of map.orphans.get(id).values()) {
        if (!map.layers.some(l => l.id === lid) || !inBounds(map, x, y) || getCell(map, lid, x, y) !== EMPTY) continue;
        setCell(map, lid, x, y, withXf(nf * now.per + cell, xf)); restored++;
        const c = chunk(map, Math.floor(x / CHUNK), Math.floor(y / CHUNK), false); if (c) c.v++;
      }
      dropFrameOrphans(map, id);
    }
    schedulePrune(map);
    // undo and redo steps hold indexes too. One on a deleted frame is kept as {o: frame id, c: cell,
    // x: transform}, which matches no cell (so undo skips it) until that frame comes back.
    const pos = new Map(now.ids.map((id, i) => [id, i]));
    const hv = v => {
      if (v && typeof v === 'object') { const nf = pos.get(v.o); return nf === undefined ? v : withXf(nf * now.per + v.c, v.x); }
      const nv = re(v);
      if (nv !== EMPTY || v === EMPTY) return nv;
      const t = tileOf(v); return { o: was.ids[Math.floor(t / was.per)], c: t % was.per, x: xfOf(v) };
    };
    const fix = e => { e.cells = e.cells.map(([lid, x, y, b0, a0]) => [lid, x, y, hv(b0), hv(a0)]); };
    map.history.forEach(fix); for (const st of map.redo.values()) st.forEach(fix);
    if (moved || lost || restored) {
      record(map, author || 'tandem', `followed the tileset's frames${moved ? `: ${moved} cell${moved === 1 ? '' : 's'} renumbered` : ''}${lost ? `, ${lost} emptied (their frame was deleted; an undo there brings them back)` : ''}${restored ? `, ${restored} back` : ''}`);
      map.version++; map.updatedAt = Date.now();
      // refetch: the cells changed under every client's copy, so each drops its chunks and fetches them again
      broadcast(map, 'reset', { ...state(map), author: author || 'tandem', refetch: true });
    }
    save(map);
    return true;
  }
  // The tile meta (names, characters, flags) follows the frames the same way, once per tileset.
  function followMeta(s) {
    const m = metaOf(s.id), now = frameShape(s);
    if (!m.frames) { m.frames = now; if (Object.keys(m.tiles).length) saveMeta(s.id); return; }
    if (sameShape(m.frames, now)) return;
    const was = m.frames; m.frames = now;
    if (was.per === now.per) {
      const pos = new Map(now.ids.map((id, i) => [id, i])), next = {};
      m.orphans = m.orphans || {};
      for (const [k, t] of Object.entries(m.tiles)) {
        const i = Number(k), id = was.ids[Math.floor(i / was.per)];
        if (id === undefined) { next[k] = t; continue; }
        const nf = pos.get(id);
        if (nf === undefined) (m.orphans[id] = m.orphans[id] || {})[i % was.per] = t;
        else next[nf * now.per + (i % now.per)] = t;
      }
      for (const id of now.ids) if (m.orphans[id]) { const nf = pos.get(id); for (const [cell, t] of Object.entries(m.orphans[id])) if (!next[nf * now.per + Number(cell)]) next[nf * now.per + Number(cell)] = t; delete m.orphans[id]; }
      if (!Object.keys(m.orphans).length) delete m.orphans;
      setImmediate(() => { // deleted for good: after the undo or redo has finished (see schedulePrune)
        const cur = deps.getSprite(s.id); if (!cur || !m.orphans) return;
        let n = 0;
        for (const id of Object.keys(m.orphans)) if (!cur.frames.some(f => f.id === id) && !restorable(cur, id)) { delete m.orphans[id]; n++; }
        if (!Object.keys(m.orphans).length) delete m.orphans;
        if (n) saveMeta(s.id);
      });
      m.tiles = next;
    }
    saveMeta(s.id);
  }
  // Called by the server after any change to a sprite's structure.
  function framesChanged(s, author) {
    if (![...maps.values()].some(m => m.tileset === s.id) && !tilesetMeta.has(s.id) && !fs.existsSync(path.join(TILESETS, s.id + '.json'))) return;
    followMeta(s);
    for (const m of maps.values()) if (m.tileset === s.id && followFrames(m, author)) broadcast(m, 'tileset', tilesFor(m));
  }

  // ---------- live ----------
  function broadcast(map, event, data) { for (const res of map.clients.keys()) sse(res, event, data); }
  function record(map, author, text) {
    const item = { author, text, at: Date.now() };
    map.activity.push(item);
    if (map.activity.length > 60) map.activity.splice(0, map.activity.length - 60);
    broadcast(map, 'activity', item);
  }
  function state(map) {
    let tiles = null;
    try { tiles = map.tileset ? tilesFor(map) : null; } catch {}
    return { id: map.id, kind: 'map', name: map.name, project: projectOf(map), width: map.width, height: map.height, chunk: CHUNK, tileset: map.tileset,
      tileW: tiles?.tileW ?? null, tileH: tiles?.tileH ?? null, layers: map.layers, markers: map.markers, stamps: map.stamps,
      version: map.version, updatedAt: map.updatedAt, source: map.source, tiles };
  }
  function structureChanged(map, author, words) {
    if (author && words) record(map, author, words);
    map.version++; map.updatedAt = Date.now(); save(map);
    broadcast(map, 'reset', { ...state(map), author });
    deps.broadcastAll('maps', list());
  }
  // Each client says which chunks it is looking at; ops for other chunks reach it only as a short
  // "changed" note (so it drops its copy and refreshes the minimap), not as cells.
  function inView(view, cx, cy) { return !view || (cx >= view.cx0 && cx <= view.cx1 && cy >= view.cy0 && cy <= view.cy1); }

  // ---------- edits ----------
  const keyOf = (lid, x, y) => `${lid}:${x}:${y}`;
  function findLayer(map, ref, fallbackKind) {
    if (ref === undefined || ref === null || ref === '') {
      const l = fallbackKind ? [...map.layers].reverse().find(x => x.kind === fallbackKind) : null;
      return l || map.layers[map.layers.length - 1];
    }
    const l = typeof ref === 'number' || /^\d+$/.test(ref) ? map.layers[Number(ref)] : map.layers.find(x => x.id === ref) || map.layers.find(x => x.name.toLowerCase() === String(ref).toLowerCase());
    if (!l) throw httpError(404, `No layer "${ref}" on this map. Layers bottom to top: ${map.layers.map((x, i) => `${i}:${x.name}`).join(', ')}.`);
    return l;
  }
  function editable(l) { if (l.locked) throw httpError(409, `The layer "${l.name}" is locked. Unlock it or pick another layer.`); return l; }
  const inBounds = (map, x, y) => Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < map.width && y < map.height;
  function rng(seed) {
    if (seed === undefined || seed === null) return Math.random;
    let s = (Number(seed) >>> 0) || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }
  // Auto-variation: a tile with variants (tiles sharing its group) becomes a random one of them,
  // never the same variant as the tile to its left or above (the floor rule), in reading order.
  function vary(map, writes, seed) {
    if (!map.tileset) return writes;
    const ts = tilesOf(map.tileset), groups = new Map();
    for (const t of ts.tiles) if (t.group) { if (!groups.has(t.group)) groups.set(t.group, []); groups.get(t.group).push(t.index); }
    const groupOf = i => { const t = ts.tiles[i]; return t && t.group && groups.get(t.group).length > 1 ? groups.get(t.group) : null; };
    const rand = rng(seed), out = new Map();
    const at = (lid, x, y) => (out.has(keyOf(lid, x, y)) ? out.get(keyOf(lid, x, y))[3] : writes.has(keyOf(lid, x, y)) ? writes.get(keyOf(lid, x, y))[3] : getCell(map, lid, x, y));
    const order = [...writes.values()].sort((a, b) => a[2] - b[2] || a[1] - b[1]);
    for (const w of order) {
      const [lid, x, y, v] = w, members = v === EMPTY ? null : groupOf(tileOf(v));
      if (!members) { out.set(keyOf(lid, x, y), w); continue; }
      const left = tileOf(at(lid, x - 1, y)), up = tileOf(at(lid, x, y - 1));
      let pick = members.filter(m => m !== left && m !== up);
      if (!pick.length) pick = members.filter(m => m !== left);
      if (!pick.length) pick = members;
      out.set(keyOf(lid, x, y), [lid, x, y, withXf(pick[Math.floor(rand() * pick.length)], xfOf(v))]);
    }
    return out;
  }
  // Applies writes (Map key -> [layerId, x, y, tile]) and marker changes ([[before, after]], already
  // applied) as one undo step, and sends each touched chunk's cells to the clients looking at it.
  function commit(map, author, writes, label, { markers = [], keepRedo = false, words } = {}) {
    const cells = [], byChunk = new Map();
    for (const [lid, x, y, v] of writes.values()) {
      if (!inBounds(map, x, y)) continue;
      const before = getCell(map, lid, x, y);
      if (before === v) continue;
      setCell(map, lid, x, y, v);
      cells.push([lid, x, y, before, v]);
      const ck = `${Math.floor(x / CHUNK)},${Math.floor(y / CHUNK)}`;
      if (!byChunk.has(ck)) byChunk.set(ck, []);
      byChunk.get(ck).push([lid, x, y, v]);
    }
    if (!cells.length && !markers.length) return { changed: 0, markers: 0, version: map.version };
    map.version++; map.updatedAt = Date.now();
    if (label !== 'undo' && label !== 'redo') {
      map.history.push({ author, label, cells, markers, n: ++map.seq });
      if (map.history.length > HISTORY) map.history.shift();
      if (!keepRedo) map.redo.delete(author);
    }
    record(map, author, words || `${WORDS[label] || label}${cells.length ? `, ${cells.length} cell${cells.length === 1 ? '' : 's'}` : ''}${markers.length ? `, ${markers.length} marker${markers.length === 1 ? '' : 's'}` : ''}`);
    const changedChunks = [];
    for (const [ck, list] of byChunk) {
      const [cx, cy] = ck.split(',').map(Number), c = chunk(map, cx, cy, true);
      c.v++; changedChunks.push([cx, cy]);
      const op = { author, label, version: map.version, chunk: [cx, cy], v: c.v, cells: list };
      for (const [res, cl] of map.clients) sse(res, inView(cl.view, cx, cy) ? 'op' : 'changed', inView(cl.view, cx, cy) ? op : { version: map.version, chunk: [cx, cy], v: c.v });
    }
    if (markers.length) broadcast(map, 'markers', { author, version: map.version, markers: map.markers });
    if (!byChunk.size && !markers.length) broadcast(map, 'changed', { version: map.version });
    const last = cells[cells.length - 1] || (markers[markers.length - 1] && (markers[markers.length - 1][1] || markers[markers.length - 1][0]));
    if (last) touch(map, author, Array.isArray(last) ? last[1] : last.x, Array.isArray(last) ? last[2] : last.y, 'edit');
    save(map);
    return { changed: cells.length, markers: markers.length, version: map.version, chunks: changedChunks.length };
  }
  const WORDS = { cells: 'painted tiles', rect: 'drew a box of tiles', fill: 'filled tiles', rows: 'painted rows of tiles', move: 'moved a block', copy: 'copied a block',
    markers: 'changed markers', turn: 'turned tiles', erase: 'erased tiles', undo: 'undid an edit', redo: 'redid an edit', import: 'imported an ASCII map' };
  function touch(map, author, x, y, kind, extra = {}) {
    map.presence.set(author, { ...(map.presence.get(author) || {}), author, x, y, kind, at: Date.now(), ...extra });
    broadcast(map, 'presence', [...map.presence.values()]);
  }

  // markers: one per cell per layer; adding where one is replaces it
  function cleanMarker(map, m, base = {}) {
    const out = { ...base };
    if (m.x !== undefined) out.x = Number(m.x);
    if (m.y !== undefined) out.y = Number(m.y);
    if (!inBounds(map, out.x, out.y)) throw httpError(400, `A marker sits on a cell inside the ${map.width}x${map.height} map: whole numbers x 0-${map.width - 1}, y 0-${map.height - 1}.`);
    if (m.kind !== undefined) { const k = String(m.kind).toLowerCase(); if (!/^[a-z][a-z0-9-]{0,19}$/.test(k)) throw httpError(400, `A marker kind is a short word: ${KINDS.join(', ')}, or your own.`); out.kind = k; }
    if (m.name !== undefined) out.name = String(m.name ?? '').trim().slice(0, 40) || null;
    if (m.char !== undefined) {
      const c = m.char === null ? null : String(m.char);
      if (c !== null && ([...c].length !== 1 || c === ' ' || c === '_')) throw httpError(400, 'A marker character is one character, not a space or "_".');
      out.char = c;
    }
    if (m.props !== undefined) {
      if (m.props === null) delete out.props;
      else {
        if (typeof m.props !== 'object' || Array.isArray(m.props) || JSON.stringify(m.props).length > 1000) throw httpError(400, 'props is a small object of names to strings, numbers or true/false (1000 characters of JSON at most).');
        out.props = m.props;
      }
    }
    if (!out.kind) out.kind = 'other';
    if (out.char === undefined) out.char = null;
    if (out.name === undefined) out.name = null;
    return out;
  }
  const sameMarker = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function placeMarker(map, m, changes) { // m complete with id and layer
    const old = map.markers.find(x => x.layer === m.layer && x.x === m.x && x.y === m.y && x.id !== m.id);
    if (old) { map.markers = map.markers.filter(x => x !== old); changes.push([old, null]); }
    map.markers.push(m);
  }
  function stampOf(map, ch) { return map.stamps.find(s => s.char === ch) || null; }
  function markerOp(map, b, author) {
    const changes = [], objLayer = () => editable(findLayer(map, b.layer, 'objects'));
    const find = id => { const m = map.markers.find(x => x.id === id); if (!m) throw httpError(404, `No marker ${JSON.stringify(id)} on this map. GET markers lists them.`); return m; };
    const adds = b.add === undefined ? [] : Array.isArray(b.add) ? b.add : [b.add];
    for (const a0 of adds) {
      const st = a0.stamp !== undefined ? stampOf(map, String(a0.stamp)) : null;
      if (a0.stamp !== undefined && !st) throw httpError(400, `No stamp "${a0.stamp}" on this map. Stamps: ${map.stamps.map(s => s.char).join(' ') || 'none'} (POST stamps adds one).`);
      const l = a0.layer !== undefined ? editable(findLayer(map, a0.layer)) : objLayer();
      if (map.markers.length >= MAX_MARKERS) throw httpError(409, `A map holds ${MAX_MARKERS} markers at most.`);
      const m = { id: newId('k'), layer: l.id, ...cleanMarker(map, { ...(st || {}), ...a0, stamp: undefined }) };
      delete m.stamp;
      placeMarker(map, m, changes); changes.push([null, m]);
    }
    if (b.move) {
      const m = find(b.move.id), before = { ...m };
      editable(map.layers.find(x => x.id === m.layer));
      const next = { ...m, ...cleanMarker(map, { x: b.move.x, y: b.move.y }, m) };
      map.markers = map.markers.filter(x => x !== m);
      placeMarker(map, next, changes); changes.push([before, next]);
    }
    if (b.set) {
      const m = find(b.set.id); editable(map.layers.find(x => x.id === m.layer));
      const before = { ...m }, next = { ...m, ...cleanMarker(map, { ...b.set, id: undefined, x: undefined, y: undefined }, m) };
      delete next.stamp;
      map.markers = map.markers.map(x => (x === m ? next : x)); changes.push([before, next]);
    }
    const removes = b.remove === undefined ? [] : Array.isArray(b.remove) ? b.remove : [b.remove];
    for (const r of removes) {
      const m = typeof r === 'object' && r ? map.markers.find(x => x.x === r.x && x.y === r.y && (r.layer === undefined || x.layer === findLayer(map, r.layer).id)) : find(r);
      if (!m) throw httpError(404, `No marker at ${JSON.stringify(r)}.`);
      editable(map.layers.find(x => x.id === m.layer));
      map.markers = map.markers.filter(x => x !== m); changes.push([m, null]);
    }
    if (!changes.length) throw httpError(400, 'markers takes {"add": {x, y, kind?, name?, char?, props?} or {x, y, stamp}}, {"move": {id, x, y}}, {"set": {id, ...}} or {"remove": id or {x, y}} (add and remove also take lists).');
    return commit(map, author, new Map(), 'markers', { markers: changes });
  }

  // paint ops: each returns writes Map(key -> [layerId, x, y, tile])
  function writesFor(map, b, fn) {
    const l = editable(findLayer(map, b.layer, 'tiles')), w = new Map();
    const put = (x, y, v) => { if (inBounds(map, x, y)) w.set(keyOf(l.id, x, y), [l.id, x, y, v]); };
    fn(l, put);
    return b.vary ? vary(map, w, b.seed) : w;
  }
  const ops = {
    cells(map, b) {
      if (!Array.isArray(b.cells)) throw httpError(400, 'cells is a list of [x, y, tile, transform?] (tile: index, character, name, or null to erase).');
      const all = xfRef(map, b.transform);
      return writesFor(map, b, (l, put) => { for (const c of b.cells) { const [x, y, t, xf] = Array.isArray(c) ? c : [c.x, c.y, c.tile, c.transform]; put(x, y, withXf(tileRef(map, t), xf === undefined ? all : xfRef(map, xf))); } });
    },
    rect(map, b) {
      const { x, y, w, h } = b;
      if (![x, y, w, h].every(Number.isInteger) || w < 1 || h < 1) throw httpError(400, 'rect needs whole numbers x, y, w, h (w and h at least 1).');
      const t = withXf(tileRef(map, b.tile), xfRef(map, b.transform));
      return writesFor(map, b, (l, put) => { for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (!b.outline || i === 0 || j === 0 || i === w - 1 || j === h - 1) put(x + i, y + j, t); });
    },
    // flood fill on one layer: touching cells of the same tile (4-way), or every cell of it ("all")
    fill(map, b) {
      const { x, y } = b;
      if (!inBounds(map, x, y)) throw httpError(400, 'The fill point is outside the map.');
      const t = withXf(tileRef(map, b.tile), xfRef(map, b.transform));
      return writesFor(map, b, (l, put) => {
        const at = getCell(map, l.id, x, y), want = tileOf(at); // a turned copy of a tile counts as that tile
        if (at === t && !b.vary) return;
        if (b.mode === 'all') { for (let yy = 0; yy < map.height; yy++) for (let xx = 0; xx < map.width; xx++) if (tileOf(getCell(map, l.id, xx, yy)) === want) put(xx, yy, t); return; }
        const seen = new Uint8Array(map.width * map.height), stack = [y * map.width + x];
        while (stack.length) {
          const i = stack.pop();
          if (seen[i]) continue;
          const px = i % map.width, py = Math.floor(i / map.width);
          if (tileOf(getCell(map, l.id, px, py)) !== want) continue;
          seen[i] = 1; put(px, py, t);
          if (px > 0) stack.push(i - 1);
          if (px < map.width - 1) stack.push(i + 1);
          if (py > 0) stack.push(i - map.width);
          if (py < map.height - 1) stack.push(i + map.width);
        }
      });
    },
  };
  // turn: flip or rotate the tiles already placed in a block (default one cell), each by the same
  // transform on top of its own. On one layer (default the top tiles layer) or "all" visible ones.
  function turnOp(map, b, author) {
    const { x, y } = b, w = b.w ?? 1, h = b.h ?? 1;
    if (![x, y, w, h].every(Number.isInteger) || w < 1 || h < 1) throw httpError(400, 'turn needs whole numbers x, y (and w, h for a block) and a transform, e.g. {"x": 3, "y": 4, "transform": "r90"}.');
    if (b.transform === undefined) throw httpError(400, 'turn needs a transform: r90, r180, r270 (clockwise), h (mirror), v (upside down), or 0-7.');
    const xf = xfRef(map, b.transform);
    const layers = b.layer === 'all' ? map.layers.filter(l => l.kind === 'tiles' && l.visible !== false && !l.locked) : [editable(findLayer(map, b.layer, 'tiles'))];
    const writes = new Map();
    for (const l of layers) for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const cx = x + i, cy = y + j; if (!inBounds(map, cx, cy)) continue;
      const v = getCell(map, l.id, cx, cy); if (v === EMPTY) continue;
      writes.set(keyOf(l.id, cx, cy), [l.id, cx, cy, withXf(tileOf(v), xfThen(xfOf(v), xf))]);
    }
    return commit(map, author, writes, 'turn');
  }
  // rows: characters as map.txt prints them. ' ' leaves a cell alone, '_' empties it. On a tiles layer
  // the characters are tile characters; on an objects layer stamp characters also place markers.
  // layer "auto" sends each character to its own layer, as the REDLINE importer does.
  function rowsOp(map, b, author) {
    const { x = 0, y = 0, rows } = b;
    if (!Array.isArray(rows) || rows.some(r => typeof r !== 'string')) throw httpError(400, 'rows is a list of strings, one character per cell.');
    const legend = b.legend && typeof b.legend === 'object' ? new Map(Object.entries(b.legend).map(([k, v]) => [k, tileRef(map, v)])) : null;
    const auto = b.layer === 'auto';
    const ts = map.tileset ? tilesFor(map) : { tiles: [] };
    const byChar = new Map(ts.tiles.filter(t => t.glyph).map(t => [t.glyph, t.index]));
    for (const t of ts.tiles) if (t.char) byChar.set(t.char, t.index);
    const layer = auto ? null : editable(findLayer(map, b.layer, 'tiles'));
    const w = new Map(), changes = [], unknown = new Set();
    // rows has no way to say a turn, so the same character over a turned tile keeps it turned
    const put = (l, cx, cy, v) => {
      if (!inBounds(map, cx, cy)) return;
      const cur = getCell(map, l.id, cx, cy);
      w.set(keyOf(l.id, cx, cy), [l.id, cx, cy, v !== EMPTY && tileOf(cur) === v ? cur : v]);
    };
    const autoLayers = auto ? autoLayerSet(map) : null;
    rows.forEach((row, j) => [...row].forEach((ch, i) => {
      const cx = x + i, cy = y + j;
      if (ch === ' ' || !inBounds(map, cx, cy)) return;
      if (ch === '_') {
        for (const l of auto ? map.layers.filter(z => !z.locked) : [layer]) {
          put(l, cx, cy, EMPTY);
          const m = map.markers.find(k => k.layer === l.id && k.x === cx && k.y === cy);
          if (m) { map.markers = map.markers.filter(k => k !== m); changes.push([m, null]); }
        }
        return;
      }
      const tile = legend && legend.has(ch) ? legend.get(ch) : byChar.get(ch);
      const st = stampOf(map, ch);
      if (auto) {
        if (tile !== undefined) { const l = autoLayers.forTile(tile); put(l, cx, cy, tile); for (const o of autoLayers.tileLayers) if (o !== l) put(o, cx, cy, EMPTY); return; }
        if (st) {
          addStampAt(map, autoLayers.objects, st, cx, cy, changes);
          if (autoLayers.floorTile !== null) put(autoLayers.floor, cx, cy, autoLayers.floorTile);
          for (const o of autoLayers.tileLayers) if (o !== autoLayers.floor) put(o, cx, cy, EMPTY);
          return;
        }
        unknown.add(ch); return;
      }
      if (layer.kind === 'objects' && st && tile === undefined) { addStampAt(map, layer, st, cx, cy, changes); return; }
      if (tile === undefined) { unknown.add(ch); return; }
      put(layer, cx, cy, tile);
    }));
    if (unknown.size) { revertMarkers(map, changes); throw httpError(400, `These characters are not tiles${auto || layer.kind === 'objects' ? ' or stamps' : ''} of this map: ${[...unknown].join(' ')}. Nothing was painted. GET map.txt shows the legend.`); }
    return commit(map, author, b.vary ? vary(map, w, b.seed) : w, 'rows', { markers: changes });
  }
  function addStampAt(map, l, st, x, y, changes) {
    editable(l);
    const m = { id: newId('k'), layer: l.id, x, y, kind: st.kind, name: st.name || null, char: st.char };
    placeMarker(map, m, changes); changes.push([null, m]);
  }
  function revertMarkers(map, changes) { // an op that fails after placing markers takes them back
    for (const [before, after] of [...changes].reverse()) {
      if (after) map.markers = map.markers.filter(k => k.id !== after.id);
      if (before) map.markers.push(before);
    }
  }
  // Which layer each kind of tile goes to when importing: solid / wall tiles to the walls layer
  // (the first tiles layer named like "wall", else the top tiles layer), others to the floor layer.
  function autoLayerSet(map) {
    const tileLayers = map.layers.filter(l => l.kind === 'tiles');
    const floor = tileLayers.find(l => /floor|ground/i.test(l.name)) || tileLayers[0];
    const walls = tileLayers.find(l => /wall/i.test(l.name)) || tileLayers[tileLayers.length - 1] || floor;
    const objects = map.layers.find(l => l.kind === 'objects') || walls;
    const ts = map.tileset ? tilesOf(map.tileset) : { tiles: [] };
    const solid = i => { const t = ts.tiles[i]; return !!t && (t.flags.includes('solid') || t.flags.includes('wall')); };
    const dot = ts.tiles.find(t => t.char === '.') || ts.tiles.find(t => t.flags.includes('floor')) || null;
    if (!floor) throw httpError(400, 'This map has no tiles layer to import into. Add one first.');
    return { floor, walls, objects, tileLayers, floorTile: dot ? dot.index : null, forTile: i => (solid(i) ? walls : floor) };
  }
  // move or copy a block of cells (and the markers in it) by dx, dy: one undo step
  function moveOp(map, b, author) {
    const { x, y, w, h } = b, dx = Number(b.dx || 0), dy = Number(b.dy || 0);
    if (![x, y, w, h, dx, dy].every(Number.isInteger) || w < 1 || h < 1) throw httpError(400, 'move needs whole numbers x, y, w, h (the block) and dx, dy (how far).');
    const layers = b.layer === undefined || b.layer === 'all' ? map.layers.filter(l => l.visible !== false) : [findLayer(map, b.layer)];
    layers.forEach(editable);
    const writes = new Map(), changes = [], put = (lid, cx, cy, v) => { if (inBounds(map, cx, cy)) writes.set(keyOf(lid, cx, cy), [lid, cx, cy, v]); };
    for (const l of layers) {
      const src = [];
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) src.push([x + i, y + j, getCell(map, l.id, x + i, y + j)]);
      if (!b.copy) for (const [cx, cy] of src) put(l.id, cx, cy, EMPTY);
      for (const [cx, cy, v] of src) if (v !== EMPTY || !b.keepUnder) put(l.id, cx + dx, cy + dy, v);
      for (const m of map.markers.filter(k => k.layer === l.id && k.x >= x && k.y >= y && k.x < x + w && k.y < y + h)) {
        if (!inBounds(map, m.x + dx, m.y + dy)) { if (!b.copy) { map.markers = map.markers.filter(k => k !== m); changes.push([m, null]); } continue; }
        const next = { ...m, id: b.copy ? newId('k') : m.id, x: m.x + dx, y: m.y + dy };
        if (!b.copy) map.markers = map.markers.filter(k => k !== m);
        placeMarker(map, next, changes); changes.push([b.copy ? null : m, next]);
      }
    }
    return commit(map, author, writes, b.copy ? 'copy' : 'move', { markers: changes });
  }

  // undo and redo per author; cells or markers someone else changed since are left alone
  function replay(map, author, entry, dir) {
    const w = new Map(), changes = [];
    let orphansChanged = false;
    for (const [lid, x, y, before, after] of entry.cells) {
      const [from, to] = dir === 'undo' ? [after, before] : [before, after];
      if (!map.layers.some(l => l.id === lid)) continue;
      // A value on a deleted frame is {o: frame id, c, x} (see followFrames). It is never written into a
      // cell: as `from` it matches the empty cell its orphan record waits on; as `to` the cell is emptied
      // and recorded as an orphan, so it comes back with the frame.
      const cur = getCell(map, lid, x, y);
      if (isOrphan(from) ? !(cur === EMPTY && orphanAt(map, from.o, lid, x, y)) : cur !== from) continue; // changed since: leave it
      if (isOrphan(from)) { dropOrphan(map, from.o, lid, x, y); orphansChanged = true; }
      if (isOrphan(to)) { addOrphan(map, to.o, [lid, x, y, to.c, to.x]); orphansChanged = true; w.set(keyOf(lid, x, y), [lid, x, y, EMPTY]); }
      else w.set(keyOf(lid, x, y), [lid, x, y, to]);
    }
    if (orphansChanged) save(map);
    for (const [b0, a0] of entry.markers || []) {
      const [from, to] = dir === 'undo' ? [a0, b0] : [b0, a0];
      if (from) {
        const cur = map.markers.find(k => k.id === from.id);
        if (!cur || !sameMarker(cur, from)) continue; // changed since: leave it
        map.markers = map.markers.filter(k => k !== cur); changes.push([cur, null]);
      }
      if (to && map.layers.some(l => l.id === to.layer) && !map.markers.some(k => k.id === to.id || (k.layer === to.layer && k.x === to.x && k.y === to.y))) {
        map.markers.push({ ...to }); changes.push([null, to]);
      }
    }
    return commit(map, author, w, dir, { markers: changes, keepRedo: true });
  }
  function undo(map, author) {
    for (let k = map.history.length - 1; k >= 0; k--) {
      if (map.history[k].author !== author) continue;
      const [entry] = map.history.splice(k, 1);
      const res = replay(map, author, entry, 'undo');
      if (!map.redo.has(author)) map.redo.set(author, []);
      map.redo.get(author).push(entry);
      save(map);
      return { ...res, undid: entry.label };
    }
    return { changed: 0, markers: 0, version: map.version, undid: null };
  }
  function redo(map, author) {
    const stack = map.redo.get(author) || [];
    const entry = stack.pop();
    if (!entry) return { changed: 0, markers: 0, version: map.version, redid: null };
    const res = replay(map, author, entry, 'redo');
    entry.n = ++map.seq;
    map.history.push(entry);
    save(map);
    return { ...res, redid: entry.label };
  }

  // layers: add, set (name, visible, locked), move, remove. Not undo steps, like a sprite's layers.
  function layerOp(map, b, author) {
    const out = {};
    if (b.add !== undefined) {
      if (map.layers.length >= MAX_LAYERS) throw httpError(400, `A map can have at most ${MAX_LAYERS} layers.`);
      const a = b.add || {}, kind = a.kind === 'objects' ? 'objects' : 'tiles';
      const l = { id: newId('ml'), name: String(a.name || `${kind === 'objects' ? 'Objects' : 'Tiles'} ${map.layers.length + 1}`).slice(0, 40), kind, visible: true, locked: false };
      const above = a.above !== undefined ? map.layers.indexOf(findLayer(map, a.above)) : map.layers.length - 1;
      map.layers.splice(above + 1, 0, l); out.layer = l.id;
    }
    if (b.set) {
      const l = findLayer(map, b.set.id ?? b.set.layer);
      if (b.set.name !== undefined) l.name = String(b.set.name).trim().slice(0, 40) || l.name;
      if (b.set.visible !== undefined) l.visible = !!b.set.visible;
      if (b.set.locked !== undefined) l.locked = !!b.set.locked;
      if (b.set.kind !== undefined) l.kind = b.set.kind === 'objects' ? 'objects' : 'tiles';
    }
    if (b.move) {
      const l = findLayer(map, b.move.id), to = Math.max(0, Math.min(map.layers.length - 1, Number(b.move.to)));
      map.layers.splice(map.layers.indexOf(l), 1); map.layers.splice(to, 0, l);
    }
    if (b.remove !== undefined) {
      const l = findLayer(map, b.remove);
      if (map.layers.length === 1) throw httpError(400, 'This is the only layer. Add another before deleting it.');
      map.layers.splice(map.layers.indexOf(l), 1);
      for (const [key] of allChunkKeys(map)) { const c = chunk(map, ...key.split(',').map(Number), false); if (c && c.layers[l.id]) { delete c.layers[l.id]; map.dirty.add(key); } }
      map.markers = map.markers.filter(m => m.layer !== l.id);
      map.history = map.history.filter(h => !h.cells.some(c => c[0] === l.id) && !(h.markers || []).some(([p, q]) => (p || q).layer === l.id));
    }
    structureChanged(map, author, 'changed the map layers');
    return { ...out, layers: map.layers };
  }
  // every chunk that exists, in memory or on disk
  function allChunkKeys(map) {
    const keys = new Set(map.chunks.keys());
    try { for (const f of fs.readdirSync(path.join(MAPS, map.id))) { const m = /^(-?\d+)_(-?\d+)\.json$/.exec(f); if (m) keys.add(`${m[1]},${m[2]}`); } } catch {}
    return [...keys].map(k => [k]);
  }
  function stampOp(map, b, author) {
    if (b.add) {
      const a = b.add, ch = String(a.char || '');
      if ([...ch].length !== 1 || ch === ' ' || ch === '_') throw httpError(400, 'A stamp needs char: one character (not a space or "_"), plus kind and name.');
      const k = String(a.kind || 'other').toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,19}$/.test(k)) throw httpError(400, `A stamp kind is a short word: ${KINDS.join(', ')}, or your own.`);
      map.stamps = map.stamps.filter(s => s.char !== ch);
      map.stamps.push({ char: ch, kind: k, name: String(a.name || k).slice(0, 40) });
    }
    if (b.remove !== undefined) map.stamps = map.stamps.filter(s => s.char !== String(b.remove));
    if (b.preset === 'redline') map.stamps = REDLINE_STAMPS.map(s => ({ ...s }));
    structureChanged(map, author, 'changed the marker stamps');
    return { stamps: map.stamps };
  }
  function settingsOp(map, b, author) {
    const words = [];
    if (b.name !== undefined) { map.name = String(b.name).trim().slice(0, 60) || map.name; words.push('renamed the map'); }
    if (b.tileset !== undefined) {
      const s = sprite(b.tileset), cur = map.tileset && deps.getSprite(map.tileset);
      if (cur) { const a = geometry(cur), z = geometry(s); if (a.tileW !== z.tileW || a.tileH !== z.tileH) throw httpError(400, `"${s.id}" has ${z.tileW}x${z.tileH} tiles; this map uses ${a.tileW}x${a.tileH}.`); }
      const waiting = orphanCount(map); // cells waiting for a deleted frame of the old set cannot come back now
      map.tileset = s.id; map.frames = frameShape(s); map.orphans = new Map(); map.orphanN = 0;
      words.push(`switched the tileset to "${s.name}"${waiting ? ` (${waiting} cell${waiting === 1 ? '' : 's'} waiting for a deleted frame of the old set will not come back)` : ''}`);
    }
    if (b.width !== undefined || b.height !== undefined) {
      const w = Number(b.width ?? map.width), h = Number(b.height ?? map.height);
      checkSize(w, h);
      for (const [key] of allChunkKeys(map)) {
        const [cx, cy] = key.split(',').map(Number), c = chunk(map, cx, cy, false);
        if (!c) continue;
        if (cx * CHUNK >= w || cy * CHUNK >= h) { map.chunks.set(key, null); map.dirty.add(key); continue; }
        for (const a of Object.values(c.layers)) for (let i = 0; i < CELLS; i++) { const x = cx * CHUNK + (i % CHUNK), y = cy * CHUNK + Math.floor(i / CHUNK); if (x >= w || y >= h) a[i] = EMPTY; }
        map.dirty.add(key);
      }
      map.markers = map.markers.filter(m => m.x < w && m.y < h);
      Object.assign(map, { width: w, height: h, history: [] }); map.redo.clear();
      words.push(`resized the map to ${w}x${h}`);
    }
    structureChanged(map, author, words.join(', ') || null);
    return { width: map.width, height: map.height, name: map.name, tileset: map.tileset };
  }

  // ---------- text views ----------
  function regionOf(map, url) {
    const q = url.searchParams, num = (k, d) => (q.has(k) ? Number(q.get(k)) : d);
    const x = num('x', 0), y = num('y', 0), w = num('w', map.width - x), h = num('h', map.height - y);
    if (![x, y, w, h].every(Number.isInteger) || w < 1 || h < 1) throw httpError(400, 'The region is whole numbers x, y, w, h (w and h at least 1).');
    const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(map.width, x + w), y1 = Math.min(map.height, y + h);
    if (x1 <= x0 || y1 <= y0) throw httpError(400, `That region is outside the ${map.width}x${map.height} map.`);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  // The character at a cell: the top marker, else the top tile; ' ' for empty.
  function charAt(map, x, y, layers, glyph, markerAt) {
    for (let k = layers.length - 1; k >= 0; k--) {
      const l = layers[k], m = markerAt.get(`${l.id}:${x}:${y}`);
      if (m) return m.char || stampChar(map, m) || KIND_CHAR[m.kind] || '?';
      const v = getCell(map, l.id, x, y);
      if (v !== EMPTY) return glyph(tileOf(v));
    }
    return ' ';
  }
  const stampChar = (map, m) => (map.stamps.find(s => s.kind === m.kind && s.name === m.name) || {}).char || null;
  function text(map, url) {
    const r = regionOf(map, url), q = url.searchParams, rulers = q.get('rulers') !== '0';
    const lref = q.get('layer'), only = lref !== null ? findLayer(map, lref) : null;
    const layers = only ? [only] : map.layers.filter(l => l.visible !== false);
    const ts = map.tileset ? tilesFor(map) : null;
    const glyph = v => (ts && ts.tiles[v] ? ts.tiles[v].glyph || '?' : '?');
    const markerAt = new Map(map.markers.map(m => [`${m.layer}:${m.x}:${m.y}`, m]));
    const used = new Set(), mused = new Map(); let turned = 0;
    const body = [];
    const pad = String(r.y + r.h - 1).length;
    if (rulers) {
      const tens = [], ones = [];
      for (let x = r.x; x < r.x + r.w; x++) { tens.push(x % 10 === 0 ? String(Math.floor(x / 10) % 10) : ' '); ones.push(String(x % 10)); }
      body.push((' '.repeat(pad + 1) + tens.join('')).trimEnd(), ' '.repeat(pad + 1) + ones.join(''));
    }
    for (let y = r.y; y < r.y + r.h; y++) {
      let line = '';
      for (let x = r.x; x < r.x + r.w; x++) {
        const ch = charAt(map, x, y, layers, glyph, markerAt);
        line += ch;
        for (let k = layers.length - 1; k >= 0; k--) { const m = markerAt.get(`${layers[k].id}:${x}:${y}`); if (m) { mused.set(ch, m); break; } const v = getCell(map, layers[k].id, x, y); if (v !== EMPTY) { used.add(tileOf(v)); turned += xfOf(v) ? 1 : 0; break; } }
      }
      body.push(rulers ? String(y).padStart(pad) + ' ' + line : line);
    }
    const head = [`# ${map.name} (${map.id}) ${map.width}x${map.height} tiles${ts ? ` of ${ts.tileW}x${ts.tileH} px, tileset "${ts.sprite}"` : ', no tileset yet'}, v${map.version}`,
      `# region x ${r.x}-${r.x + r.w - 1}, y ${r.y}-${r.y + r.h - 1}. Layers bottom to top: ${map.layers.map((l, i) => `${i}:${l.name} (${l.kind}${l.visible === false ? ', hidden' : ''}${l.locked ? ', locked' : ''})`).join(', ')}`,
      `# view: ${only ? `layer "${only.name}"` : 'all visible layers, the top tile or marker of each cell'}. ' ' is empty.`,
      '# POST rows takes these characters back (\' \' leaves a cell alone, \'_\' empties it; layer "auto" puts each on its own layer).',
      '# tiles:'];
    if (ts) for (const t of ts.tiles) if (used.has(t.index) || q.get('legend') === 'all') head.push(`${t.glyph || '?'}=${t.index}${t.name ? ' ' + t.name : ''}${t.flags.length ? ' [' + t.flags.join(', ') + ']' : ''}${t.group ? ' {' + t.group + '}' : ''}`);
    if (turned) head.push(`# ${turned} of these cells show a flipped or rotated tile (the characters do not say which: GET chunks has each cell's transform).`);
    head.push('# markers:');
    for (const [ch, m] of mused) head.push(`${ch}=${m.kind}${m.name ? ' ' + m.name : ''}`);
    for (const s of map.stamps) if (!mused.has(s.char)) head.push(`${s.char}=${s.kind} ${s.name}  (stamp, not placed here)`);
    return head.join('\n') + '\n\n' + body.join('\n') + '\n';
  }

  // ---------- REDLINE // 1989 ASCII format ----------
  // Exactly what scripts/level.gd reads: one character per tile, rows split on "\n", a space is no
  // cell, '#' wall, '.' floor, 'P' player start and l/b/i/g weapons (all standing on floor).
  function parseAscii(textIn) {
    const t = String(textIn).replace(/\r\n?/g, '\n');
    const trailingNewline = t.endsWith('\n');
    const rows = (trailingNewline ? t.slice(0, -1) : t).split('\n');
    const width = Math.max(1, ...rows.map(r => [...r.replace(/\s+$/, '')].length));
    return { rows, width, height: rows.length, trailingNewline };
  }
  function redlineText(map) {
    const ts = map.tileset ? tilesOf(map.tileset) : null;
    const markerAt = new Map(map.markers.map(m => [`${m.layer}:${m.x}:${m.y}`, m]));
    const layers = map.layers.filter(l => l.visible !== false);
    const glyph = v => { const t = ts && ts.tiles[v]; return t ? t.char || (t.flags.includes('solid') || t.flags.includes('wall') ? '#' : '.') : '#'; };
    const out = [];
    for (let y = 0; y < map.height; y++) {
      let line = '';
      for (let x = 0; x < map.width; x++) line += charAt(map, x, y, layers, glyph, markerAt);
      out.push(line.replace(/\s+$/, ''));
    }
    const trailing = map.source && map.source.format === 'redline' ? map.source.trailingNewline !== false : true;
    return out.join('\n') + (trailing ? '\n' : '');
  }
  // A placeholder tileset for an imported map that has none: REDLINE's own code-drawn tiles (a
  // quiet floor with a darker seam, an outlined grey wall), plus a plain outlined tile per other char.
  function placeholderTileset(name, chars, size, author, project) {
    const T = size, pal = ['#2a2036', '#1d1626', '#000000', '#5a5a64', '#7a7a86', '#8b5a2b', '#3a6ea5', '#2f7d4a', '#a03a5a', '#c8a040', '#6a4a8a', '#3a8a8a'];
    const frames = [], tiles = {};
    const cel = () => new Array(T * T).fill(-1);
    const fillR = (c, x, y, w, h, s) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (i >= 0 && j >= 0 && i < T && j < T) c[j * T + i] = s; };
    chars.forEach((ch, k) => {
      const c = cel();
      if (ch === '.') { fillR(c, 0, 0, T, T, 0); fillR(c, 0, T - 1, T, 1, 1); fillR(c, T - 1, 0, 1, T, 1); tiles[k] = { name: 'floor', char: '.', flags: ['floor'] }; }
      else if (ch === '#') { fillR(c, 0, 0, T, T, 2); fillR(c, 2, 2, T - 4, T - 4, 3); fillR(c, 2, 2, T - 4, 3, 4); tiles[k] = { name: 'wall', char: '#', flags: ['solid'] }; }
      else { fillR(c, 0, 0, T, T, 2); fillR(c, 2, 2, T - 4, T - 4, 5 + (k % 7)); tiles[k] = { name: `tile ${ch}`, char: ch }; }
      frames.push({ id: newId('f'), duration: 100, cels: { l1: c } });
    });
    const s = deps.createSprite({ name: `${name} tiles`, width: T, height: T, palette: pal, frames, layers: [{ id: 'l1', name: 'Layer 1', visible: true, locked: false, opacity: 1 }], project: project || null }, author);
    metaOf(s.id).tiles = tiles; saveMeta(s.id);
    return s.id;
  }
  // Import ASCII into a new map (or, with into, over an existing one). Tiles are matched by their
  // character in the tileset; stamp characters become markers standing on the '.' tile.
  function importAscii(textIn, opts, author) {
    const p = parseAscii(textIn);
    if (!p.rows.some(r => r.trim())) throw httpError(400, 'That map text is empty.');
    const stamps = opts.stamps === 'default' ? DEFAULT_STAMPS : REDLINE_STAMPS;
    let map = opts.into ? getMap(opts.into) : null;
    const stampSet = map ? map.stamps : stamps;
    const chars = [...new Set(p.rows.join(''))].filter(ch => ch !== ' ' && ch !== '\t');
    let tileset = map ? map.tileset : opts.tileset || null;
    if (!tileset) {
      const tileChars = ['.', '#', ...chars.filter(ch => ch !== '.' && ch !== '#' && !stampSet.some(s => s.char === ch))];
      tileset = placeholderTileset(opts.name || 'Imported map', tileChars, Number(opts.tileSize) || 32, author, opts.into ? undefined : opts.project);
    } else sprite(tileset);
    const ts = tilesOf(tileset);
    const missing = chars.filter(ch => !ts.tiles.some(t => t.char === ch) && !stampSet.some(s => s.char === ch));
    if (missing.length) throw httpError(400, `These characters are neither tile characters of "${tileset}" nor stamps: ${missing.join(' ')}. Give tiles those characters (POST /api/tilesets/${tileset}) or add stamps, then import again.`);
    if (!map) {
      checkSize(p.width, p.height);
      map = makeMap({ id: slug(opts.id || opts.name || 'imported map'), name: String(opts.name || 'Imported map').slice(0, 60), width: p.width, height: p.height, tileset,
        stamps: stamps.map(s => ({ ...s })), source: { format: 'redline', trailingNewline: p.trailingNewline }, project: opts.project || null });
      record(map, author, `made this map from ${p.width}x${p.height} ASCII`);
    } else map.source = { format: 'redline', trailingNewline: p.trailingNewline };
    const res = rowsOp(map, { x: Number(opts.x) || 0, y: Number(opts.y) || 0, rows: p.rows.map(r => r.replace(/\t/g, ' ')), layer: 'auto' }, author);
    // the import itself is not something to undo into an empty map
    if (!opts.into) { map.history = []; map.redo.clear(); }
    structureChanged(map, author, null);
    if (!opts.into && map.project) deps.projectsChanged();
    return { id: map.id, name: map.name, project: projectOf(map), width: map.width, height: map.height, tileset, ...res };
  }

  // ---------- pictures ----------
  function renderPng(map, url) {
    const r = regionOf(map, url), q = url.searchParams;
    const tp = map.tileset ? tilePixels(map.tileset) : null;
    const tw = tp ? tp.geo.tileW : 8, th = tp ? tp.geo.tileH : 8;
    const per = q.has('tile') ? Math.max(1, Math.min(tw, Number(q.get('tile')) || 1)) : null; // pixels per tile, downsampled
    const scale = per ? 1 : Math.max(1, Math.min(8, Math.floor(Number(q.get('scale') || 1)) || 1));
    const cw = per || tw * scale, chh = per ? Math.max(1, Math.round(per * th / tw)) : th * scale;
    const W = r.w * cw, H = r.h * chh;
    if (W * H > MAX_PNG_PIXELS) throw httpError(400, `That picture would be ${W}x${H} px. Ask for a region (x, y, w, h) or fewer pixels per tile (tile=4).`);
    const lref = q.get('layer'), layers = lref !== null ? [findLayer(map, lref)] : map.layers.filter(l => l.visible !== false);
    const out = new Uint8ClampedArray(W * H * 4);
    const bg = q.get('bg') ? q.get('bg').replace('#', '') : null;
    if (bg && /^[0-9a-f]{6}$/i.test(bg)) { const c = [0, 2, 4].map(i => parseInt(bg.slice(i, i + 2), 16)); for (let i = 0; i < W * H; i++) out.set([...c, 255], i * 4); }
    const grid = q.has('grid'), markers = q.get('markers') !== '0';
    const markerAt = new Map(map.markers.map(m => [`${m.layer}:${m.x}:${m.y}`, m]));
    for (let ty = 0; ty < r.h; ty++) for (let tx = 0; tx < r.w; tx++) {
      const mx = r.x + tx, my = r.y + ty;
      for (const l of layers) {
        const v = getCell(map, l.id, mx, my);
        if (v !== EMPTY) {
          const px = tp && tp.px[tileOf(v)], xf = xfOf(v);
          for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
            const [sx, sy] = xfSrc(xf, Math.floor(x * tw / cw), Math.floor(y * th / chh), tw, th), o = ((ty * chh + y) * W + tx * cw + x) * 4;
            const s = px ? [px[(sy * tw + sx) * 4], px[(sy * tw + sx) * 4 + 1], px[(sy * tw + sx) * 4 + 2], px[(sy * tw + sx) * 4 + 3]] : ((sx + sy) & 1 ? [255, 0, 255, 255] : [0, 0, 0, 255]);
            if (s[3] > 127) out.set([s[0], s[1], s[2], 255], o);
          }
        }
        const m = markers && markerAt.get(`${l.id}:${mx}:${my}`);
        if (m) { // a square in the kind's colour, outlined in black, in the middle of the cell
          const c = KIND_COLOUR[m.kind] || KIND_COLOUR.other, s0 = Math.floor(Math.min(cw, chh) / 4), s1 = Math.ceil(Math.min(cw, chh) * 3 / 4);
          for (let y = s0; y < s1; y++) for (let x = s0; x < s1; x++) {
            const edge = y === s0 || x === s0 || y === s1 - 1 || x === s1 - 1;
            out.set(edge ? [0, 0, 0, 255] : [...c, 255], ((ty * chh + y) * W + tx * cw + x) * 4);
          }
        }
      }
      if (grid && cw >= 4) for (let k = 0; k < cw; k++) { out.set([128, 128, 128, 120], ((ty * chh) * W + tx * cw + k) * 4); }
      if (grid && chh >= 4) for (let k = 0; k < chh; k++) { out.set([128, 128, 128, 120], ((ty * chh + k) * W + tx * cw) * 4); }
    }
    return encodePng(W, H, (x, y, raw, o) => { const i = (y * W + x) * 4; raw[o] = out[i]; raw[o + 1] = out[i + 1]; raw[o + 2] = out[i + 2]; raw[o + 3] = out[i + 3]; });
  }
  // One pixel per cell: the average colour of the top tile, markers in their kind's colour.
  function minimapPng(map) {
    const tp = map.tileset ? tilePixels(map.tileset) : null, W = map.width, H = map.height;
    const layers = map.layers.filter(l => l.visible !== false), out = new Uint8ClampedArray(W * H * 4);
    for (const l of layers) {
      for (let cy = 0; cy * CHUNK < H; cy++) for (let cx = 0; cx * CHUNK < W; cx++) {
        const c = chunk(map, cx, cy, false), a = c && c.layers[l.id];
        if (!a) continue;
        for (let i = 0; i < CELLS; i++) {
          const v = a[i]; if (v === EMPTY) continue;
          const x = cx * CHUNK + (i % CHUNK), y = cy * CHUNK + Math.floor(i / CHUNK);
          if (x >= W || y >= H) continue;
          const t = tileOf(v), col = tp && tp.avg[t] && tp.avg[t][3] ? tp.avg[t] : [255, 0, 255, 255];
          out.set(col, (y * W + x) * 4);
        }
      }
    }
    for (const m of map.markers) if (m.x < W && m.y < H && layers.some(l => l.id === m.layer)) out.set([...(KIND_COLOUR[m.kind] || KIND_COLOUR.other), 255], (m.y * W + m.x) * 4);
    return encodePng(W, H, (x, y, raw, o) => { const i = (y * W + x) * 4; raw[o] = out[i]; raw[o + 1] = out[i + 1]; raw[o + 2] = out[i + 2]; raw[o + 3] = out[i + 3]; });
  }
  // All tiles of a tileset in one atlas, `columns` wide (16 by default), plus where each one is.
  function atlas(spriteId, columns) {
    const tp = tilePixels(spriteId);
    if (!tp) throw httpError(404, `No sprite called "${spriteId}".`);
    const { tileW, tileH, count } = tp.geo, cols = Math.max(1, Math.min(count || 1, columns || 16)), rows = Math.max(1, Math.ceil(count / cols));
    return { cols, rows, W: cols * tileW, H: rows * tileH, tileW, tileH, count, png: () => encodePng(cols * tileW, rows * tileH, (x, y, raw, o) => {
      const i = Math.floor(y / tileH) * cols + Math.floor(x / tileW);
      if (i >= count) { raw[o + 3] = 0; return; }
      const px = tp.px[i], k = ((y % tileH) * tileW + (x % tileW)) * 4;
      raw[o] = px[k]; raw[o + 1] = px[k + 1]; raw[o + 2] = px[k + 2]; raw[o + 3] = px[k + 3];
    }) };
  }

  // ---------- Godot 4 export ----------
  // A TileSet (.tres) over the tiles atlas, with each tile's name, char and flags as custom data and
  // a full-cell collision square on solid tiles; and a scene (.tscn) with one TileMapLayer per tiles
  // layer and a Marker2D per marker (kind, name and char as metadata).
  function godotTileset(map, url) {
    if (!map.tileset) throw httpError(400, 'This map has no tileset yet.');
    const ts = tilesOf(map.tileset), a = atlas(map.tileset, 16);
    const tex = url.searchParams.get('texture') || `res://${map.id}-tiles.png`;
    if (!/^res:\/\/[\w./ -]+\.png$/.test(tex)) throw httpError(400, 'texture is a res:// path to a .png.');
    const hw = ts.tileW / 2, hh = ts.tileH / 2, str = s => JSON.stringify(String(s ?? ''));
    const lines = ['[gd_resource type="TileSet" load_steps=3 format=3]', '', `[ext_resource type="Texture2D" path=${str(tex)} id="1_tex"]`, '',
      '[sub_resource type="TileSetAtlasSource" id="TileSetAtlasSource_1"]', 'texture = ExtResource("1_tex")', `texture_region_size = Vector2i(${ts.tileW}, ${ts.tileH})`];
    for (const t of ts.tiles) {
      const c = `${t.index % a.cols}:${Math.floor(t.index / a.cols)}/0`;
      lines.push(`${c} = 0`);
      if (t.flags.includes('solid') || t.flags.includes('wall')) lines.push(`${c}/physics_layer_0/polygon_0/points = PackedVector2Array(${-hw}, ${-hh}, ${hw}, ${-hh}, ${hw}, ${hh}, ${-hw}, ${hh})`);
      lines.push(`${c}/custom_data_0 = ${str(t.name)}`, `${c}/custom_data_1 = ${str(t.char)}`, `${c}/custom_data_2 = ${str(t.flags.join(','))}`);
    }
    lines.push('', '[resource]', `tile_size = Vector2i(${ts.tileW}, ${ts.tileH})`, 'physics_layer_0/collision_layer = 1',
      'custom_data_layer_0/name = "name"', 'custom_data_layer_0/type = 4', 'custom_data_layer_1/name = "char"', 'custom_data_layer_1/type = 4',
      'custom_data_layer_2/name = "flags"', 'custom_data_layer_2/type = 4', 'sources/0 = SubResource("TileSetAtlasSource_1")', '');
    return lines.join('\n');
  }
  function godotScene(map, url) {
    if (!map.tileset) throw httpError(400, 'This map has no tileset yet.');
    const ts = tilesOf(map.tileset), cols = Math.max(1, Math.min(ts.count || 1, 16));
    const tres = url.searchParams.get('tileset') || `res://${map.id}-tileset.tres`;
    if (!/^res:\/\/[\w./ -]+\.tres$/.test(tres)) throw httpError(400, 'tileset is a res:// path to a .tres.');
    const str = s => JSON.stringify(String(s ?? '')), node = s => String(s).replace(/[^\w-]+/g, '_');
    const lines = ['[gd_scene load_steps=2 format=3]', '', `[ext_resource type="TileSet" path=${str(tres)} id="1_ts"]`, '', `[node name=${str(node(map.name) || 'Map')} type="Node2D"]`];
    for (const l of map.layers.filter(x => x.kind === 'tiles')) {
      // TileMapLayer.tile_map_data: u16 format (0), then per cell x, y (i16), source, atlas x, atlas y, alternative (u16), little-endian
      const bytes = [0, 0];
      const u16 = v => bytes.push(v & 255, (v >> 8) & 255);
      for (let y = 0; y < map.height; y++) for (let x = 0; x < map.width; x++) {
        const v = getCell(map, l.id, x, y);
        if (v === EMPTY) continue;
        // a turned tile keeps its atlas cell; Godot's alternative id carries the transform bits
        const t = tileOf(v), xf = xfOf(v), alt = (xf & XF_H ? 4096 : 0) | (xf & XF_V ? 8192 : 0) | (xf & XF_T ? 16384 : 0);
        u16(x & 0xffff); u16(y & 0xffff); u16(0); u16(t % cols); u16(Math.floor(t / cols)); u16(alt);
      }
      lines.push('', `[node name=${str(node(l.name))} type="TileMapLayer" parent="."]`, ...(l.visible === false ? ['visible = false'] : []), `tile_map_data = PackedByteArray(${bytes.join(', ')})`, 'tile_set = ExtResource("1_ts")');
    }
    if (map.markers.length) {
      lines.push('', '[node name="Markers" type="Node2D" parent="."]');
      const seen = new Map();
      for (const m of map.markers) {
        const base = node(`${m.kind}_${m.name || m.char || 'marker'}`), n = (seen.get(base) || 0) + 1; seen.set(base, n);
        lines.push('', `[node name=${str(n > 1 ? `${base}_${n}` : base)} type="Marker2D" parent="Markers"]`, `position = Vector2(${(m.x + 0.5) * ts.tileW}, ${(m.y + 0.5) * ts.tileH})`,
          `metadata/kind = ${str(m.kind)}`, `metadata/name = ${str(m.name)}`, `metadata/char = ${str(m.char)}`, `metadata/cell = Vector2i(${m.x}, ${m.y})`);
        if (m.props) for (const [k, v] of Object.entries(m.props)) if (/^\w+$/.test(k)) lines.push(`metadata/${k} = ${typeof v === 'number' ? v : typeof v === 'boolean' ? v : str(v)}`);
      }
    }
    return lines.join('\n') + '\n';
  }
  const GODOT_MAP_README = `Tandem map for Godot 4

  <id>-tiles.png     every tile of the tileset in one atlas (16 wide)
  <id>-tileset.tres  a TileSet over that atlas: each tile's name, char and flags as custom data
                     ("name", "char", "flags"), and a full-cell collision square on solid tiles
  <id>.tscn          a Node2D with one TileMapLayer per tiles layer and a Marker2D per marker
                     (metadata kind, name, char, cell, and any props). A flipped or rotated
                     tile keeps its atlas cell and carries the turn in its alternative id
                     (TileSetAtlasSource TRANSFORM_FLIP_H / FLIP_V / TRANSPOSE), Godot 4.2 or later

Put the three files in the same res:// folder you exported for (the paths are written into
them). In Project Settings set Rendering > Textures > Default Texture Filter to Nearest, and turn
Mipmaps off on the PNG's import. Instance the .tscn, or read the markers from code:
  for m in $Map/Markers.get_children(): print(m.get_meta("kind"), m.get_meta("cell"))
`;

  // ---------- http ----------
  async function route(req, res, url) {
    const p = url.pathname;
    if (p === '/api/maps' && req.method === 'GET') {
      const q = url.searchParams.get('project');
      return send(res, 200, list(q === null || q === '' || q === 'all' ? undefined : deps.resolveProject(q)));
    }
    if (p === '/api/maps' && req.method === 'POST') {
      const b = await readJson(req), author = authorOf(b, req, url);
      const project = deps.resolveProject(b.project);
      if (b.ascii !== undefined) return send(res, 200, { ok: true, ...importAscii(b.ascii, { name: b.name, id: b.id, tileset: b.tileset, tileSize: b.tileSize, stamps: b.stamps, project }, author) });
      const w = Number(b.width ?? 64), h = Number(b.height ?? b.width ?? 64);
      checkSize(w, h);
      if (b.tileset) sprite(b.tileset);
      const name = String(b.name || 'Untitled map').trim().slice(0, 60) || 'Untitled map';
      const layers = Array.isArray(b.layers) && b.layers.length ? b.layers.slice(0, MAX_LAYERS).map((l, i) => ({ id: `ml${i + 1}`, name: String(l.name || l).slice(0, 40), kind: l.kind === 'objects' ? 'objects' : 'tiles', visible: true, locked: false })) : null;
      const map = makeMap({ id: slug(b.id || name), name, width: w, height: h, tileset: b.tileset || null, layers, stamps: b.stamps === 'redline' ? REDLINE_STAMPS.map(s => ({ ...s })) : null, project });
      record(map, author, `made this ${w}x${h} map`);
      structureChanged(map, author, null);
      if (project) deps.projectsChanged();
      return send(res, 200, { ok: true, id: map.id, name: map.name, width: w, height: h, tileset: map.tileset, project });
    }
    if (p === '/api/maps/import' && req.method === 'POST') { // body: the ASCII text itself
      const t = (await readBody(req, 8e6)).toString('utf8'), q = url.searchParams, author = q.get('author') || req.headers['x-tandem-author'] || 'anonymous';
      return send(res, 200, { ok: true, ...importAscii(t, { name: q.get('name') || 'Imported map', tileset: q.get('tileset') || null, tileSize: q.get('tileSize'), into: q.get('into') || null, x: q.get('x'), y: q.get('y'), stamps: q.get('stamps'), project: deps.resolveProject(q.get('project')) }, String(author).slice(0, 40)) });
    }
    if (p === '/api/maps/rename' && req.method === 'POST') { const b = await readJson(req); return send(res, 200, { ok: true, ...settingsOp(getMap(b.id), { name: b.name }, authorOf(b, req, url)) }); }
    if (p === '/api/maps/delete' && req.method === 'POST') {
      const b = await readJson(req), map = getMap(b.id);
      writeNow(map);
      const trash = path.join(DATA, 'trash'), stamp = Date.now();
      fs.mkdirSync(trash, { recursive: true });
      for (const [from, to] of [[`${map.id}.json`, `map-${map.id}-${stamp}.json`], [`${map.id}.history.json`, `map-${map.id}-${stamp}.history.json`], [map.id, `map-${map.id}-${stamp}`]])
        if (fs.existsSync(path.join(MAPS, from))) fs.renameSync(path.join(MAPS, from), path.join(trash, to));
      maps.delete(map.id);
      broadcast(map, 'deleted', { id: map.id, author: authorOf(b, req, url) });
      deps.broadcastAll('maps', list()); deps.projectsChanged();
      return send(res, 200, { ok: true });
    }
    const tm = /^\/api\/tilesets\/([a-z0-9-]+)(?:\/(tiles\.png|tiles\.json))?$/.exec(p);
    if (tm) {
      if (req.method === 'POST' && !tm[2]) { const b = await readJson(req); return send(res, 200, { ok: true, ...tilesetOp(sprite(tm[1]).id, b) }); }
      if (req.method === 'GET' && !tm[2]) return send(res, 200, tilesOf(sprite(tm[1]).id));
      if (req.method === 'GET') return atlasRoute(res, url, sprite(tm[1]).id, tm[2]);
    }
    const m = /^\/api\/m\/([a-z0-9-]+)\/([\w.-]+)$/.exec(p);
    if (!m) throw httpError(404, `No route ${req.method} ${p}. See GET /AGENTS.md.`);
    const map = getMap(m[1]), r = m[2];
    if (req.method === 'GET') {
      if (r === 'map') return send(res, 200, state(map));
      if (r === 'map.txt') return send(res, 200, text(map, url), 'text/plain; charset=utf-8');
      if (r === 'redline.txt') return send(res, 200, redlineText(map), 'text/plain; charset=utf-8', dl(url, `${map.id}.txt`));
      if (r === 'map.png') return send(res, 200, renderPng(map, url), 'image/png', dl(url, `${map.id}.png`));
      if (r === 'minimap.png') return send(res, 200, minimapPng(map), 'image/png');
      if (r === 'markers') return send(res, 200, { markers: map.markers, stamps: map.stamps });
      if (r === 'activity') return send(res, 200, map.activity);
      if (r === 'presence') return send(res, 200, [...map.presence.values()]);
      if (r === 'tiles.png' || r === 'tiles.json') { if (!map.tileset) throw httpError(400, 'This map has no tileset yet.'); return atlasRoute(res, url, map.tileset, r, map.id); }
      if (r === 'godot-tileset.tres') return send(res, 200, godotTileset(map, url), 'text/plain; charset=utf-8', dl(url, `${map.id}-tileset.tres`));
      if (r === 'godot.tscn') return send(res, 200, godotScene(map, url), 'text/plain; charset=utf-8', dl(url, `${map.id}.tscn`));
      if (r === 'godot-readme') return send(res, 200, GODOT_MAP_README, 'text/plain; charset=utf-8');
      if (r === 'chunks') { // ?x=&y=&w=&h= in cells (default the whole map): every chunk touching it
        const g = regionOf(map, url), cx0 = Math.floor(g.x / CHUNK), cy0 = Math.floor(g.y / CHUNK), cx1 = Math.floor((g.x + g.w - 1) / CHUNK), cy1 = Math.floor((g.y + g.h - 1) / CHUNK);
        if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CHUNKS_PER_GET) throw httpError(400, `That is more than ${MAX_CHUNKS_PER_GET} chunks; ask for a smaller region.`);
        const out = [];
        for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
          const c = chunk(map, cx, cy, false);
          out.push({ cx, cy, v: c ? c.v : 0, layers: c ? Object.fromEntries(Object.entries(c.layers).filter(([, a]) => a.some(v => v !== EMPTY)).map(([lid, a]) => [lid, rle(Array.from(a))])) : {} });
        }
        return send(res, 200, { chunk: CHUNK, version: map.version, chunks: out });
      }
      if (r === 'events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        const client = String(url.searchParams.get('client') || newId('c')).slice(0, 40);
        sse(res, 'reset', state(map));
        sse(res, 'presence', [...map.presence.values()]);
        sse(res, 'history', map.activity);
        sse(res, 'maps', list());
        map.clients.set(res, { client, view: null });
        deps.allClients.add(res);
        req.on('close', () => { map.clients.delete(res); deps.allClients.delete(res); });
        return;
      }
    }
    if (req.method === 'POST') {
      const b = await readJson(req), author = authorOf(b, req, url);
      if (ops[r]) return send(res, 200, { ok: true, ...commit(map, author, ops[r](map, b), r === 'cells' && b.cells.every(c => (Array.isArray(c) ? c[2] : c.tile) === null) ? 'erase' : r) });
      if (r === 'rows') return send(res, 200, { ok: true, ...rowsOp(map, b, author) });
      if (r === 'move') return send(res, 200, { ok: true, ...moveOp(map, b, author) });
      if (r === 'turn') return send(res, 200, { ok: true, ...turnOp(map, b, author) });
      if (r === 'markers') return send(res, 200, { ok: true, ...markerOp(map, b, author) });
      if (r === 'layers') return send(res, 200, { ok: true, ...layerOp(map, b, author) });
      if (r === 'stamps') return send(res, 200, { ok: true, ...stampOp(map, b, author) });
      if (r === 'settings') return send(res, 200, { ok: true, ...settingsOp(map, b, author) });
      if (r === 'tiles') { if (!map.tileset) throw httpError(400, 'This map has no tileset yet.'); return send(res, 200, { ok: true, ...tilesetOp(map.tileset, b) }); }
      if (r === 'import') {
        if (typeof b.ascii !== 'string') throw httpError(400, 'import takes {"ascii": "<map text>", "x"?, "y"?}: the text is painted over this map, each character on its own layer.');
        return send(res, 200, { ok: true, ...importAscii(b.ascii, { into: map.id, x: b.x, y: b.y }, author) });
      }
      if (r === 'undo') return send(res, 200, { ok: true, ...undo(map, author) });
      if (r === 'redo') return send(res, 200, { ok: true, ...redo(map, author) });
      if (r === 'view') { // {client, x, y, w, h}: the cells this client is looking at (a margin of one chunk is added)
        for (const cl of map.clients.values()) if (cl.client === b.client) {
          cl.view = [b.x, b.y, b.w, b.h].every(Number.isFinite) ? { cx0: Math.floor(b.x / CHUNK) - 1, cy0: Math.floor(b.y / CHUNK) - 1, cx1: Math.floor((b.x + b.w) / CHUNK) + 1, cy1: Math.floor((b.y + b.h) / CHUNK) + 1 } : null;
        }
        return send(res, 200, { ok: true });
      }
      if (r === 'presence') {
        const x = Number(b.x), y = Number(b.y);
        if (inBounds(map, x, y)) touch(map, author, x, y, b.kind || 'cursor', { sel: b.sel && typeof b.sel === 'object' ? { x: b.sel.x, y: b.sel.y, w: b.sel.w, h: b.sel.h } : null });
        else { map.presence.delete(author); broadcast(map, 'presence', [...map.presence.values()]); }
        return send(res, 200, { ok: true });
      }
    }
    throw httpError(404, `No route ${req.method} ${p}. See GET /AGENTS.md.`);
  }
  const dl = (url, name) => (url.searchParams.has('download') ? { 'content-disposition': `attachment; filename="${name}"` } : {});
  function atlasRoute(res, url, spriteId, which, name = spriteId) { // name: what the file is called (a map's exports use the map id)
    const a = atlas(spriteId, Number(url.searchParams.get('columns')) || 16);
    if (which === 'tiles.png') return send(res, 200, a.png(), 'image/png', dl(url, `${name}-tiles.png`));
    const ts = tilesOf(spriteId);
    return send(res, 200, { image: `${name}-tiles.png`, width: a.W, height: a.H, columns: a.cols, tileW: a.tileW, tileH: a.tileH, count: a.count,
      tiles: ts.tiles.map(t => ({ ...t, x: (t.index % a.cols) * a.tileW, y: Math.floor(t.index / a.cols) * a.tileH })) });
  }
  // presence older than five minutes goes, and maps whose tileset sprite changed tell their viewers
  setInterval(() => {
    const now = Date.now();
    for (const map of maps.values()) {
      let gone = false;
      for (const [k, pr] of map.presence) if (now - pr.at > 5 * 60_000) { map.presence.delete(k); gone = true; }
      if (gone) broadcast(map, 'presence', [...map.presence.values()]);
      if (map.clients.size && map.tileset) {
        const s = deps.getSprite(map.tileset);
        if (s && map.seenTileset !== undefined && map.seenTileset !== s.version) { try { broadcast(map, 'tileset', tilesFor(map)); } catch {} }
        map.seenTileset = s ? s.version : undefined;
      }
    }
  }, 1500).unref();

  return { loadAll, flushAll, route, list, framesChanged, projectsOf, checkIds, setProject, clearProject, handles: p => p === '/api/maps' || p.startsWith('/api/maps/') || p.startsWith('/api/m/') || p.startsWith('/api/tilesets/'),
    _internal: { parseAscii, redlineText, CHUNK, xfThen, xfSrc } };
}

module.exports = { create, CHUNK, MAX_MAP, REDLINE_STAMPS, XF_SHIFT, XF_NAMES };
