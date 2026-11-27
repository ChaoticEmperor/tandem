#!/usr/bin/env node
// Tandem: a pixel editor that people and agents edit at the same time.
// Zero dependencies. Browsers get live updates over Server-Sent Events; everyone
// (browser, agent, CLI) writes through the same small HTTP API.
//
// A project is a folder of sprites. A sprite has a palette, layers and frames; each
// (frame, layer) pair is a "cel" of palette slots. Pixels store a slot, not a colour,
// so changing a slot recolours every pixel that uses it.

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const check = require('./lib/check');
const measure = require('./lib/measure');
const crypto = require('crypto');
const engineer = require('./lib/engineer');
const colour = require('./lib/colour');
const exporter = require('./lib/export');
const projectsLib = require('./lib/projects');

const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port ?? process.env.TANDEM_PORT ?? 7480);
// Localhost only by default: there is no auth. Pass --host 0.0.0.0 to share on the LAN.
const HOST = args.host || process.env.TANDEM_HOST || '127.0.0.1';
const DATA = path.resolve(args.data || process.env.TANDEM_DATA || path.join(__dirname, 'data'));
const DOCS = path.join(DATA, 'docs');
const REFS = path.join(DATA, 'refs');
const REF_TYPES = { '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const MAX_SIDE = 256;
const projects = projectsLib.create({ DATA, httpError });
// Access: requests from this machine are always allowed. Others need the token, sent as the
// x-tandem-token header, ?token= (once; the page then keeps it in a cookie), or that cookie.
// The token comes from TANDEM_TOKEN, else data/token (made on first start that shares beyond localhost).
const LOCAL_ONLY = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
function loadToken() {
  if (process.env.TANDEM_TOKEN) return process.env.TANDEM_TOKEN;
  const f = path.join(DATA, 'token');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch {}
  if (LOCAL_ONLY) return null;
  const t = require('crypto').randomBytes(18).toString('base64url');
  fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(f, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();
const isLoopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function allowed(req, url) {
  if (!TOKEN || isLoopback(req)) return true;
  const crypto = require('crypto'), safe = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const cookie = /(?:^|;\s*)tandem_token=([^;]+)/.exec(req.headers.cookie || '');
  return safe(req.headers['x-tandem-token'], TOKEN) || safe(url.searchParams.get('token'), TOKEN) || (cookie && safe(decodeURIComponent(cookie[1]), TOKEN));
}
const MAX_COLOURS = 256;
const MAX_LAYERS = 32;
const MAX_FRAMES = 256;
const HISTORY = 500;
const EMPTY = -1;
// One fixed character per palette slot, used by the text view and by `rows` without a legend.
// '.' and ' ' mean "leave this pixel alone"; '_' means "clear it".
const GLYPHS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@$%&*+=?!~^<>()[]{}/\\:;,\'"`';
const DEFAULT_PALETTE = ['#14201c', '#3b4a45', '#7c8b84', '#c3ccc6', '#f4f6f2', '#5b3a29', '#a0522d', '#e08a4c',
  '#f2c14e', '#f7e7a1', '#8bbf5a', '#2f7d4a', '#2fb5a8', '#3a6ea5', '#273b7a', '#7b4fa3', '#e8618c', '#c8443a'];

// ---------- documents ----------
const docs = new Map(); // id -> doc
const allClients = new Set(); // every SSE response, for project-wide events
let seq = 0;
const newId = p => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function checkSize(w, h) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > MAX_SIDE || h > MAX_SIDE)
    throw httpError(400, `Width and height must be whole numbers from 1 to ${MAX_SIDE}.`);
}
function slug(name) {
  const base = String(name || 'sprite').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'sprite';
  let id = base, n = 2;
  while (docs.has(id)) id = `${base}-${n++}`;
  return id;
}
// Fields a sprite file holds. Anything else in a file (from a newer or older Tandem) is kept as it is
// and written back on save; `pixels` is the pre-layers form, turned into a cel below.
const DOC_FIELDS = ['id', 'name', 'width', 'height', 'palette', 'locked', 'layers', 'frames', 'version', 'updatedAt', 'refs', 'activity', 'grid', 'loop', 'notes', 'project', 'refCrops'];
// A reference crop is a rect at 1x, {x, y, w, h} in whole pixels, kept per sprite per attached reference.
const isCrop = c => c && typeof c === 'object' && [c.x, c.y, c.w, c.h].every(Number.isInteger) && c.x >= 0 && c.y >= 0 && c.w >= 1 && c.h >= 1 && c.w <= 8192 && c.h <= 8192;
function cleanCrops(src) {
  const out = {};
  if (src && typeof src === 'object') for (const [n, c] of Object.entries(src)) if (isCrop(c)) out[n] = { x: c.x, y: c.y, w: c.w, h: c.h };
  return out;
}
function makeDoc(src) {
  const { id, name, width, height, palette, locked, version, updatedAt, refs, activity, grid, loop, notes, project, refCrops } = src;
  const extra = {};
  for (const [k, v] of Object.entries(src)) if (!DOC_FIELDS.includes(k) && k !== 'pixels' && k !== 'extra') extra[k] = v;
  if (src.extra && typeof src.extra === 'object') Object.assign(extra, src.extra);
  checkSize(width, height);
  let { layers, frames } = src;
  if (!layers || !frames) { // a single-layer sprite from before layers existed
    layers = [{ id: 'l1', name: 'Layer 1', visible: true, locked: false, opacity: 1 }];
    frames = [{ id: 'f1', duration: 150, cels: src.pixels && src.pixels.length === width * height ? { l1: src.pixels } : {} }];
  }
  const doc = {
    id, name: String(name || id).slice(0, 60), width, height,
    palette: (palette || DEFAULT_PALETTE).slice(0, MAX_COLOURS), locked: !!locked,
    layers, frames, version: version || 0, updatedAt: updatedAt || Date.now(),
    grid: Number.isInteger(grid) ? grid : 0, loop: exporter.LOOPS.includes(loop) ? loop : null, refs: Array.isArray(refs) ? refs : [], refCrops: cleanCrops(refCrops), notes: Array.isArray(notes) ? notes.slice(-MAX_NOTES) : [], activity: Array.isArray(activity) ? activity.slice(-60) : [],
    project: typeof project === 'string' && project ? project : null, extra,
    history: [], redo: new Map(), seq: 0, clients: new Set(), presence: new Map(), saveTimer: null,
  };
  docs.set(id, doc);
  return doc;
}
function save(doc) {
  clearTimeout(doc.saveTimer);
  doc.saveTimer = setTimeout(() => writeNow(doc), 300);
}
function writeNow(doc) {
  clearTimeout(doc.saveTimer); doc.saveTimer = null;
  fs.mkdirSync(DOCS, { recursive: true });
  // undo and redo live in a side file, so a restart keeps them
  const hfile = path.join(DOCS, doc.id + '.history.json');
  // (frame steps keep a removed frame's cels, run-length packed: see packEntry)
  const history = doc.history.filter(h => h.kind !== 'palette' || h.after === doc.version).map(packEntry);
  const redo = Object.fromEntries([...doc.redo].map(([a, st]) => [a, st.map(packEntry)]));
  fs.writeFileSync(hfile + '.tmp', JSON.stringify({ history, redo, seq: doc.seq }));
  fs.renameSync(hfile + '.tmp', hfile);
  const file = path.join(DOCS, doc.id + '.json'), tmp = file + '.tmp';
  const { id, name, width, height, palette, locked, layers, frames, version, updatedAt, refs, activity, grid, loop, notes } = doc;
  // no project (or no crops) is written as no field at all, so such a sprite's file looks as it did before them
  const crops = Object.keys(doc.refCrops).length ? { refCrops: doc.refCrops } : {};
  fs.writeFileSync(tmp, JSON.stringify({ ...doc.extra, id, name, width, height, palette, locked, layers, frames, version, updatedAt, refs, activity, grid, loop, notes, ...crops, ...(doc.project ? { project: doc.project } : {}) }));
  fs.renameSync(tmp, file);
}
function loadAll() {
  fs.mkdirSync(DOCS, { recursive: true });
  for (const f of fs.readdirSync(DOCS)) {
    if (!f.endsWith('.json') || f.endsWith('.history.json')) continue;
    try {
      const doc = makeDoc(JSON.parse(fs.readFileSync(path.join(DOCS, f), 'utf8')));
      try {
        const h = JSON.parse(fs.readFileSync(path.join(DOCS, doc.id + '.history.json'), 'utf8'));
        doc.history = Array.isArray(h.history) ? h.history.slice(-HISTORY).map(unpackEntry) : [];
        doc.redo = new Map(Object.entries(h.redo || {}).map(([a, st]) => [a, st.map(unpackEntry)]));
        doc.seq = Number.isInteger(h.seq) ? h.seq : Math.max(0, ...doc.history.map(e => e.n || 0));
      } catch {}
    }
    catch (e) { console.error(`skipped ${f}: ${e.message}`); }
  }
  // One-time move of the single-canvas file (data/canvas.json, colours stored as hex) into a sprite.
  const legacy = path.join(DATA, 'canvas.json');
  if (!docs.size && fs.existsSync(legacy)) {
    const old = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    const palette = [...new Set(old.pixels.filter(Boolean))].slice(0, MAX_COLOURS);
    const pal = palette.length ? palette : DEFAULT_PALETTE;
    makeDoc({ id: 'main', name: 'Main', width: old.width, height: old.height, palette: pal, version: old.version,
      pixels: old.pixels.map(c => (c ? pal.indexOf(c) : EMPTY)) });
    writeNow(docs.get('main'));
    fs.renameSync(legacy, legacy + '.migrated');
    console.log(`moved ${legacy} into sprite "main"`);
  }
  if (!docs.size) {
    const [w, h] = sizeArg();
    save(makeDoc({ id: 'main', name: 'Main', width: w, height: h }));
  }
}
function sizeArg() { return [Number(args.width || 32), Number(args.height || args.width || 32)]; }
// A sprite's project as listed: one that names a project no longer in the list counts as Unsorted.
const projectOf = d => (d.project && projects.has(d.project) ? d.project : null);
// filter: undefined for every sprite, null for Unsorted, else a project id
function docList(filter) {
  return [...docs.values()].filter(d => filter === undefined || projectOf(d) === filter).sort((a, b) => a.name.localeCompare(b.name))
    .map(d => ({ id: d.id, name: d.name, width: d.width, height: d.height, colours: d.palette.length,
      layers: d.layers.filter(l => !l.draft).length, frames: d.frames.length, version: d.version, updatedAt: d.updatedAt, project: projectOf(d) }));
}
// ?project=<id or name>, or unsorted; absent (or "all") lists everything
function projectFilter(url) {
  const q = url.searchParams.get('project');
  return q === null || q === '' || q === 'all' ? undefined : projects.resolve(q);
}
function projectList() {
  const count = (arr, id) => arr.filter(x => x === id).length;
  const sp = [...docs.values()].map(projectOf), mp = maps.projectsOf();
  return { projects: projects.all().map(p => ({ ...p, sprites: count(sp, p.id), maps: count(mp, p.id) })),
    unsorted: { sprites: count(sp, null), maps: count(mp, null) }, total: { sprites: sp.length, maps: mp.length } };
}
function projectsChanged({ sprites = false, maps: mapsToo = false } = {}) {
  broadcastAll('projects', projectList());
  if (sprites) broadcastAll('docs', docList());
  if (mapsToo) broadcastAll('maps', maps.list());
}
function getDoc(id) {
  const doc = docs.get(id);
  if (!doc) throw httpError(404, `No sprite called "${id}". GET /api/docs lists them.`);
  return doc;
}

// ---------- layers, frames, cels ----------
function findLayer(doc, ref) {
  if (ref === undefined || ref === null || ref === '') return null;
  const l = typeof ref === 'number' ? doc.layers[ref] : doc.layers.find(x => x.id === ref) || doc.layers.find(x => x.name.toLowerCase() === String(ref).toLowerCase());
  if (!l) throw httpError(404, `No layer "${ref}". GET canvas lists the layers (index 0 is the bottom).`);
  return l;
}
// The layer an edit lands on: the one asked for, else the top layer that is not a draft.
function targetLayer(doc, ref) {
  return findLayer(doc, ref) || [...doc.layers].reverse().find(l => !l.draft) || doc.layers[doc.layers.length - 1];
}
function findFrame(doc, ref) {
  if (ref === undefined || ref === null || ref === '') return doc.frames[0];
  const f = typeof ref === 'number' || /^\d+$/.test(ref) ? doc.frames[Number(ref)] : doc.frames.find(x => x.id === ref);
  if (!f) throw httpError(404, `No frame "${ref}". Frames are numbered from 0; this sprite has ${doc.frames.length}.`);
  return f;
}
const frameIndex = (doc, f) => doc.frames.indexOf(f);
function celOf(doc, frame, layer, create) {
  let c = frame.cels[layer.id];
  if (!c && create) c = frame.cels[layer.id] = new Array(doc.width * doc.height).fill(EMPTY);
  return c || null;
}
// Flatten the visible layers of a frame into palette slots (the top non-empty pixel wins).
function composite(doc, frame, { drafts = true, only = null } = {}) {
  const out = new Array(doc.width * doc.height).fill(EMPTY);
  for (const l of doc.layers) {
    if (only ? l !== only : (!l.visible || (l.draft && !drafts))) continue;
    const c = frame.cels[l.id];
    if (!c) continue;
    for (let i = 0; i < out.length; i++) if (c[i] !== EMPTY) out[i] = c[i];
  }
  return out;
}
// Every cel in the sprite, for operations that rewrite all pixels (palette remaps, resize).
function* allCels(doc) { for (const f of doc.frames) for (const k of Object.keys(f.cels)) yield [f, k]; }

// ---------- colours ----------
const COLOR_RE = /^#([0-9a-f]{6}|[0-9a-f]{8})$/;
function color(c) {
  if (c === null || c === undefined || c === '' || c === 'transparent' || c === 'none') return null;
  if (typeof c !== 'string') throw httpError(400, `Bad colour ${JSON.stringify(c)}. Use #rgb, #rrggbb, #rrggbbaa or null.`);
  let s = c.trim().toLowerCase();
  if (/^[0-9a-f]{6}$/.test(s)) s = '#' + s; // Lospec style, no '#'
  if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + [...s.slice(1)].map(ch => ch + ch).join('');
  if (!COLOR_RE.test(s)) throw httpError(400, `Bad colour ${JSON.stringify(c)}. Use #rgb, #rrggbb, #rrggbbaa or null.`);
  if (s.length === 9 && s.endsWith('ff')) s = s.slice(0, 7);
  return s;
}
const rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
function nearest(palette, hex) {
  // "Redmean" weighted RGB distance: cheap and close enough to perceptual for snapping.
  const [r1, g1, b1] = rgb(hex); let best = 0, bd = Infinity;
  palette.forEach((p, i) => {
    const [r2, g2, b2] = rgb(p), rm = (r1 + r2) / 2;
    const d = (2 + rm / 256) * (r1 - r2) ** 2 + 4 * (g1 - g2) ** 2 + (2 + (255 - rm) / 256) * (b1 - b2) ** 2;
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}
// Colour (hex, null, or a palette slot number) -> palette slot. New colours join the palette
// unless it is locked or full, in which case they snap to the nearest existing colour.
function slotOf(doc, c) {
  if (typeof c === 'number') {
    if (!Number.isInteger(c) || c < -1 || c >= doc.palette.length) throw httpError(400, `Palette slot ${c} does not exist (the palette has ${doc.palette.length}).`);
    return c;
  }
  const hex = color(c);
  if (hex === null) return EMPTY;
  const i = doc.palette.indexOf(hex);
  if (i >= 0) return i;
  if (!doc.palette.length) { doc.palette.push(hex); paletteChanged(doc); return 0; }
  if (doc.locked || doc.palette.length >= MAX_COLOURS) return nearest(doc.palette, hex);
  doc.palette.push(hex);
  paletteChanged(doc);
  return doc.palette.length - 1;
}
function paletteChanged(doc) { broadcast(doc, 'palette', { palette: doc.palette, locked: doc.locked }); save(doc); }

// ---------- edits ----------
function inBounds(doc, x, y) { return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < doc.width && y < doc.height; }
function put(doc, writes, x, y, s) { if (inBounds(doc, x, y)) writes.set(y * doc.width + x, s); }
// Where an edit lands. With {draft: true} it goes to the author's draft layer, which sits on top
// and is shown to everyone until the person accepts or rejects it.
function resolveTarget(doc, b, author) {
  const frame = findFrame(doc, b.frame);
  let layer;
  if (b.draft) {
    const into = targetLayer(doc, b.layer);
    layer = doc.layers.find(l => l.draft === author && l.target === into.id);
    if (!layer) {
      if (doc.layers.length >= MAX_LAYERS) throw httpError(400, `A sprite can have at most ${MAX_LAYERS} layers.`);
      layer = { id: newId('l'), name: `Draft by ${author}`, visible: true, locked: false, opacity: 1, draft: author, target: into.id };
      doc.layers.push(layer);
      structureChanged(doc, author, 'draft');
    }
  } else {
    layer = targetLayer(doc, b.layer);
    if (layer.locked) throw httpError(409, `The layer "${layer.name}" is locked. Unlock it or pick another layer.`);
  }
  return { frame, layer };
}
// A selection shown to others: its box, plus rle for a lasso or wand mask (run lengths over the box,
// row by row, starting with an unselected run). A bad or oversized rle is dropped: the box still shows.
const SEL_RUNS = 4000;
function selOf(s) {
  if (!s || !['x', 'y', 'w', 'h'].every(k => Number.isInteger(s[k])) || s.w < 1 || s.h < 1 || s.w > MAX_SIDE || s.h > MAX_SIDE) return null;
  const out = { x: s.x, y: s.y, w: s.w, h: s.h }, r = s.rle;
  if (Array.isArray(r) && r.length <= SEL_RUNS && r.every(n => Number.isInteger(n) && n >= 0) && r.reduce((a, n) => a + n, 0) === s.w * s.h) out.rle = r;
  return out;
}
const CLASH_MS = 10_000;
function commit(doc, author, target, writes, label, { keepRedo = false } = {}) {
  const { frame, layer } = target;
  const cel = celOf(doc, frame, layer, writes.size > 0);
  const changes = [], overwrote = [], now = Date.now();
  doc.touched = doc.touched || new Map(); // "frame:layer:i" -> {author, at}: who last changed each pixel, briefly
  if (cel) for (const [i, after] of writes) {
    const before = cel[i];
    if (before !== after) {
      cel[i] = after; changes.push([i, before, after]);
      const key = `${frame.id}:${layer.id}:${i}`, t = doc.touched.get(key);
      if (t && t.author !== author && now - t.at < CLASH_MS && label !== 'undo' && label !== 'redo') overwrote.push([i % doc.width, Math.floor(i / doc.width), t.author]);
      doc.touched.set(key, { author, at: now });
    }
  }
  if (doc.touched.size > 20000) for (const [k, t] of doc.touched) if (now - t.at > CLASH_MS) doc.touched.delete(k);
  if (!changes.length) return { changed: 0, version: doc.version, layer: layer.id, frame: frameIndex(doc, frame) };
  doc.version++;
  doc.updatedAt = Date.now();
  doc.history.push({ author, label, frame: frame.id, layer: layer.id, changes, n: ++doc.seq });
  if (doc.history.length > HISTORY) doc.history.shift();
  if (!keepRedo) doc.redo.delete(author); // a fresh edit ends the redo trail
  record(doc, author, `${OP_WORDS[label] || label}, ${changes.length} px${layer.draft ? ' (draft)' : ''}`);
  if (overwrote.length) { const whose = [...new Set(overwrote.map(o => o[2]))].join(', '); record(doc, author, `painted over ${overwrote.length} px that ${whose} had just changed`); }
  broadcast(doc, 'op', { author, label, version: doc.version, layer: layer.id, frame: frame.id,
    pixels: changes.map(([i, , a]) => [i % doc.width, Math.floor(i / doc.width), a]), ...(overwrote.length ? { overwrote } : {}) });
  touch(doc, author, changes[changes.length - 1][0], 'edit');
  save(doc);
  return { changed: changes.length, version: doc.version, layer: layer.id, frame: frameIndex(doc, frame), ...(overwrote.length ? { overwrote: overwrote.length } : {}) };
}

// mask: clips any paint call to these pixels, as a selection does in the page. A list of [x, y]
// pixels, [x, y, w, h] rects or {x, y, w, h} (w, h default 1); parts off the canvas are ignored.
// Returns a Uint8Array over the canvas (1 = paintable), or null when there is no mask.
const MASK_MAX = 100_000;
function maskOf(doc, m) {
  if (m === undefined || m === null) return null;
  const how = 'mask is a list of [x, y] pixels, [x, y, w, h] rects or {x, y, w, h}';
  if (!Array.isArray(m)) throw httpError(400, `${how}.`);
  if (m.length > MASK_MAX) throw httpError(400, `mask has ${m.length} entries, more than ${MASK_MAX}: send rects ([x, y, w, h]) for large areas.`);
  const W = doc.width, H = doc.height, out = new Uint8Array(W * H);
  m.forEach((e, n) => {
    const v = Array.isArray(e) ? (e.length === 2 ? [...e, 1, 1] : e.length === 4 ? e : null) : e && typeof e === 'object' ? [e.x, e.y, e.w ?? 1, e.h ?? 1] : null;
    if (!v || !v.every(Number.isInteger) || v[2] < 1 || v[3] < 1) throw httpError(400, `mask entry ${n} (${JSON.stringify(e)}): ${how}, whole numbers, w and h at least 1. Nothing was painted.`);
    const x0 = Math.max(0, v[0]), y0 = Math.max(0, v[1]), x1 = Math.min(W, v[0] + v[2]), y1 = Math.min(H, v[1] + v[3]);
    for (let y = y0; y < y1; y++) out.fill(1, y * W + x0, Math.max(y * W + x0, y * W + x1));
  });
  return out;
}
// Runs a paint op with its mask: the op sees target.mask (fill keeps inside it), then every write
// outside the mask is dropped.
// mask and onlyOver both clip: paintOp keeps writes over the onlyOver colour, maskedFn those in the mask.
const maskedFn = fn => (doc, b, target) => maskedOp(doc, fn, b, target);
function maskedOp(doc, fn, b, target) {
  const mask = maskOf(doc, b.mask), writes = fn(doc, b, { ...target, mask });
  if (mask) for (const i of writes.keys()) if (!mask[i]) writes.delete(i);
  return writes;
}

const ops = {
  pixels(doc, b) {
    if (!Array.isArray(b.pixels)) throw httpError(400, 'pixels must be a list of [x, y, colour] or {x, y, color}.');
    const w = new Map();
    for (const p of b.pixels) {
      const [x, y, c] = Array.isArray(p) ? p : [p.x, p.y, p.color ?? p.colour];
      put(doc, w, x, y, slotOf(doc, c));
    }
    return w;
  },
  rect(doc, b) {
    const { x, y, w: rw, h: rh } = b, s = slotOf(doc, b.color ?? b.colour), w = new Map();
    for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++)
      if (!b.outline || i === 0 || j === 0 || i === rw - 1 || j === rh - 1) put(doc, w, x + i, y + j, s);
    return w;
  },
  line(doc, b) {
    let { x0, y0 } = b; const { x1, y1 } = b, s = slotOf(doc, b.color ?? b.colour), w = new Map();
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (let n = 0; n < 4 * MAX_SIDE; n++) {
      put(doc, w, x0, y0, s);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
    return w;
  },
  // Ellipse filling the box x, y, w, h (outline unless filled). Pixel centres inside the ellipse are
  // painted; the outline is the inside pixels that touch the outside, so edges stay one pixel wide.
  ellipse(doc, b) {
    const s = slotOf(doc, b.color ?? b.colour), w = new Map();
    for (const [x, y] of ellipseCells(b.x, b.y, b.w, b.h, !!b.filled)) put(doc, w, x, y, s);
    return w;
  },
  // Flood fill reads the target layer only, like most editors' default.
  // mode: "touching" (default, 4-way), "diagonal" (8-way) or "all" (every pixel of that colour).
  // With dither: {a, b, level, matrix} the region gets an ordered Bayer mix of a and b
  // (level 0 = all a .. matrix² = all b) instead of one colour.
  fill(doc, b, target) {
    const { x, y } = b, w = new Map();
    if (!inBounds(doc, x, y)) throw httpError(400, 'The fill point is outside the canvas.');
    const pt = b.pattern ? patternSpec(doc, b.pattern) : null;
    const dz = !pt && b.dither ? ditherSpec(doc, b.dither) : null, s = dz || pt ? null : slotOf(doc, b.color ?? b.colour);
    const src = celOf(doc, target.frame, target.layer, false) || new Array(doc.width * doc.height).fill(EMPTY);
    const W = doc.width;
    if (!dz && !pt && src[y * W + x] === s) return w;
    for (const i of fillRegion(src, W, x, y, b.mode, target.mask)) {
      const px = i % W, py = Math.floor(i / W);
      if (pt) { const v = pt.at(px, py); if (v !== KEEP) w.set(i, v); continue; }
      w.set(i, dz ? (colour.ditherOn(dz.m, px, py, dz.level) ? dz.b : dz.a) : s);
    }
    return w;
  },
  // A dithered gradient across a box: {x, y, w, h, a, b (or colors: [...]), direction, matrix, only}.
  // direction: "down" (a at the top, default), "up", "right" or "left". With colors, each neighbouring
  // pair is dithered in turn. only: "painted" leaves the layer's empty pixels empty (shading a shape).
  gradient(doc, b, target) {
    const { x, y, w: gw, h: gh } = b, out = new Map();
    if (![x, y, gw, gh].every(Number.isInteger) || gw < 1 || gh < 1) throw httpError(400, 'gradient needs whole numbers x, y, w, h (w and h at least 1).');
    const list = Array.isArray(b.colors) ? b.colors : [b.a, b.b];
    if (list.length < 2 || list.some(v => v === undefined)) throw httpError(400, 'gradient needs a and b, or colors: a list of two or more.');
    const slots = list.map(v => slotOf(doc, v)), m = colour.matrix(b.matrix === undefined ? 4 : Number(b.matrix)), n2 = m.length ** 2;
    const dir = b.direction || 'down';
    if (!['down', 'up', 'right', 'left'].includes(dir)) throw httpError(400, 'direction is down, up, right or left.');
    const cel = b.only === 'painted' ? celOf(doc, target.frame, target.layer, false) : null;
    if (b.only === 'painted' && !cel) return out;
    const len = dir === 'down' || dir === 'up' ? gh : gw, segs = slots.length - 1;
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const px = x + i, py = y + j;
      if (!inBounds(doc, px, py) || (cel && cel[py * doc.width + px] === EMPTY)) continue;
      const pos = dir === 'down' ? j : dir === 'up' ? gh - 1 - j : dir === 'right' ? i : gw - 1 - i;
      const t = len === 1 ? 0 : pos / (len - 1), sv = t * segs, seg = Math.min(segs - 1, Math.floor(sv));
      // level from the position inside the segment; the ends land exactly on their colours
      const level = Math.round((sv - seg) * n2);
      out.set(py * doc.width + px, colour.ditherOn(m, px, py, level) ? slots[seg + 1] : slots[seg]);
    }
    return out;
  },
  // Paint text rows at (x, y). With a legend, each character maps through it (to a colour, null,
  // or a palette slot number). Without one, the characters are the sprite's own palette glyphs,
  // exactly as GET canvas.txt prints them, so an agent can read, edit and send rows straight back.
  rows(doc, b) {
    const { x = 0, y = 0, rows, legend } = b, w = new Map();
    if (!Array.isArray(rows)) throw httpError(400, 'rows must be a list of strings.');
    let map;
    if (legend && Object.keys(legend).length) { map = new Map(Object.entries(legend).map(([k, v]) => [k, slotOf(doc, v)])); if (!map.has('_')) map.set('_', EMPTY); }
    else {
      map = new Map(doc.palette.map((_, i) => [GLYPHS[i], i]).filter(([g]) => g));
      map.set('_', EMPTY);
    }
    const unknown = new Set();
    rows.forEach((row, j) => [...row].forEach((ch, i) => {
      if (map.has(ch)) put(doc, w, x + i, y + j, map.get(ch));
      else if (ch !== '.' && ch !== ' ') unknown.add(ch);
    }));
    if (unknown.size) throw httpError(400, `These characters are not in the legend or palette: ${[...unknown].join(' ')}. Nothing was painted.`);
    return w;
  },
};

// The pixels a fill at (x, y) reaches on one cel: same slot, touching (4-way), diagonal (8-way) or all.
// mask (optional, a Uint8Array): the fill stays inside it, as if its edge were a wall.
function fillRegion(src, W, x, y, mode, mask) {
  const want = src[y * W + x], out = [];
  if (mask && !mask[y * W + x]) return out;
  if (mode === 'all') { src.forEach((v, i) => { if (v === want && (!mask || mask[i])) out.push(i); }); return out; }
  const diag = mode === 'diagonal';
  const seen = new Uint8Array(src.length), stack = [y * W + x];
  while (stack.length) {
    const i = stack.pop();
    if (seen[i] || src[i] !== want || (mask && !mask[i])) continue;
    seen[i] = 1; out.push(i);
    const px = i % W;
    if (px > 0) stack.push(i - 1);
    if (px < W - 1) stack.push(i + 1);
    if (i >= W) stack.push(i - W);
    if (i + W < src.length) stack.push(i + W);
    if (diag) {
      if (px > 0 && i >= W) stack.push(i - W - 1);
      if (px < W - 1 && i >= W) stack.push(i - W + 1);
      if (px > 0 && i + W < src.length) stack.push(i + W - 1);
      if (px < W - 1 && i + W < src.length) stack.push(i + W + 1);
    }
  }
  return out;
}
// {cells: [[0, 1], [1, 0]] or ["01", "10"], colors: [a, b, ...]} -> a tile anchored at the canvas
// origin (so neighbouring fills line up). A cell value picks a colour from colors; null, -1 or "."
// leaves that pixel alone, and so does a colour given as "keep". A colour may be null to clear.
const KEEP = -2, MAX_TILE = 32, MAX_PATTERN_COLOURS = 16;
// The built-in tiles (the page offers the same ones): 1 is colors[1], 0 is colors[0].
const PATTERNS = {
  checker: ['01', '10'], 25: ['10', '00'], 'lines-h': ['1', '0'], 'lines-v': ['10'],
  diagonal: ['1000', '0100', '0010', '0001'], dots: ['1000', '0000', '0010', '0000'], crosshatch: ['1001', '0110', '0110', '1001'],
};
function patternSpec(doc, p) {
  const how = `pattern needs {cells: rows of colour indexes (e.g. [[0, 1], [1, 0]] or ["01", "10"]), colors: [a, b, ...]}, or {name: ${Object.keys(PATTERNS).join(' | ')}, colors: [a, b]}`;
  if (p && typeof p === 'object' && p.name !== undefined && p.cells === undefined) {
    if (!PATTERNS[p.name]) throw httpError(400, `No built-in pattern "${p.name}": ${Object.keys(PATTERNS).join(', ')}.`);
    p = { ...p, cells: PATTERNS[p.name] };
  }
  if (!p || typeof p !== 'object' || !Array.isArray(p.cells) || !Array.isArray(p.colors)) throw httpError(400, how + '.');
  if (!p.colors.length || p.colors.length > MAX_PATTERN_COLOURS) throw httpError(400, `pattern colors is a list of 1 to ${MAX_PATTERN_COLOURS} colours.`);
  const slots = p.colors.map(c => (c === 'keep' ? KEEP : slotOf(doc, c)));
  const rows = p.cells.map(r => (typeof r === 'string' ? [...r].map(ch => (ch === '.' ? null : /^[0-9]$/.test(ch) ? Number(ch) : ch)) : r));
  const h = rows.length, w = h ? (Array.isArray(rows[0]) ? rows[0].length : 0) : 0;
  if (!h || !w || h > MAX_TILE || w > MAX_TILE) throw httpError(400, `pattern cells is 1 to ${MAX_TILE} rows of 1 to ${MAX_TILE} cells.`);
  for (const r of rows) {
    if (!Array.isArray(r) || r.length !== w) throw httpError(400, 'Every row of pattern cells has the same length.');
    for (const v of r) if (!(v === null || v === -1 || (Number.isInteger(v) && v >= 0 && v < slots.length)))
      throw httpError(400, `pattern cell ${JSON.stringify(v)} is not a colour index: use 0 to ${slots.length - 1}, or null / "." to leave the pixel alone.`);
  }
  return { w, h, at: (x, y) => { const v = rows[y % h][x % w]; return v === null || v === -1 ? KEEP : slots[v]; } };
}
// onlyOver: a slot, "#hex" already in the palette, or "empty": paint changes only pixels of the
// target layer that have that colour now. Used by every paint route, like a colour mask.
function onlyOverSlot(doc, v) {
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < -1 || v >= doc.palette.length) throw httpError(400, `onlyOver: palette slot ${v} does not exist (the palette has ${doc.palette.length}).`);
    return v;
  }
  if (v === 'empty' || v === 'none' || v === 'transparent') return EMPTY;
  const hex = color(v);
  const i = hex === null ? EMPTY : doc.palette.indexOf(hex);
  if (i < 0 && hex !== null) throw httpError(400, `onlyOver: ${hex} is not in the palette, so no pixel has it. Give a palette slot, a palette colour, or "empty".`);
  return i;
}
function paintOp(doc, b, target, fn) {
  if (b.onlyOver === undefined || b.onlyOver === null) return fn(doc, b, target);
  const want = onlyOverSlot(doc, b.onlyOver), writes = fn(doc, b, target); // checked first, so a bad mask paints nothing
  const cel = celOf(doc, target.frame, target.layer, false);
  for (const i of [...writes.keys()]) if ((cel ? cel[i] : EMPTY) !== want) writes.delete(i);
  return writes;
}
// {a, b, level, matrix} -> slots and a Bayer matrix; level runs 0..matrix² (16 for the 4x4).
function ditherSpec(doc, d) {
  if (typeof d !== 'object' || d.a === undefined || d.b === undefined) throw httpError(400, 'dither needs {a, b, level, matrix}: two colours, how much of b (0 to matrix²), and 2, 4 or 8.');
  const m = colour.matrix(d.matrix === undefined ? 4 : Number(d.matrix)), max = m.length ** 2, level = Number(d.level ?? max / 2);
  if (!Number.isInteger(level) || level < 0 || level > max) throw httpError(400, `dither level is a whole number from 0 (all a) to ${max} (all b) for a ${m.length}x${m.length} matrix.`);
  return { a: slotOf(doc, d.a), b: slotOf(doc, d.b), level, m };
}

function ellipseCells(x0, y0, w, h, filled) {
  w = Math.max(1, Math.floor(w)); h = Math.max(1, Math.floor(h));
  const cx = (w - 1) / 2, cy = (h - 1) / 2, rx = w / 2, ry = h / 2, inside = new Set(), out = [];
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (((i - cx) / rx) ** 2 + ((j - cy) / ry) ** 2 <= 1) inside.add(j * w + i);
  for (const k of inside) {
    const i = k % w, j = Math.floor(k / w);
    const edge = i === 0 || j === 0 || i === w - 1 || j === h - 1 || [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => !inside.has((j + dy) * w + i + dx));
    if (filled || edge) out.push([x0 + i, y0 + j]);
  }
  return out;
}

// Undo and redo are per author. Pixels someone else has painted over since are left alone.
function replay(doc, author, entry, dir) {
  const frame = doc.frames.find(f => f.id === entry.frame), layer = doc.layers.find(l => l.id === entry.layer);
  if (!frame || !layer) return null; // the frame or layer is gone
  const cel = celOf(doc, frame, layer, true), w = new Map();
  for (const [i, before, after] of entry.changes) {
    const [from, to] = dir === 'undo' ? [after, before] : [before, after];
    if (cel[i] === from) w.set(i, to);
  }
  const res = commit(doc, author, { frame, layer }, w, dir, { keepRedo: true });
  if (res.changed) doc.history.pop(); // undo and redo steps are not themselves undoable
  return res;
}
function undo(doc, author) {
  for (let k = doc.history.length - 1; k >= 0; k--) {
    if (doc.history[k].author !== author) continue;
    if (doc.history[k].kind === 'palette') {
      const e = doc.history[k];
      if (doc.version !== e.after) return { changed: 0, version: doc.version, undid: null,
        reason: 'The sprite has changed since your palette edit, so undoing it would overwrite later work. Fix it by hand, or ask the others to undo theirs first.' };
      doc.history.splice(k, 1);
      doc.palette = e.before.palette;
      doc.frames.forEach((f, i) => { f.cels = e.before.cels[i] || {}; });
      doc.version++;
      record(doc, author, 'undid a palette change');
      paletteChanged(doc); resetAll(doc, author);
      return { changed: 1, version: doc.version, undid: 'palette' };
    }
    if (doc.history[k].kind === 'frames') {
      const [entry] = doc.history.splice(k, 1);
      const res = frameSteps(doc, author, entry, 'undo');
      if (res.reason) return { ...res, undid: null }; // refused, and dropped so the next undo goes on to the edit before it
      if (!doc.redo.has(author)) doc.redo.set(author, []);
      doc.redo.get(author).push(entry);
      return { ...res, undid: entry.label };
    }
    const [entry] = doc.history.splice(k, 1);
    const res = replay(doc, author, entry, 'undo');
    if (!res) continue;
    if (!doc.redo.has(author)) doc.redo.set(author, []);
    doc.redo.get(author).push(entry);
    return { ...res, undid: entry.label };
  }
  return { changed: 0, version: doc.version, undid: null };
}
function redo(doc, author) {
  const stack = doc.redo.get(author) || [];
  while (stack.length) {
    const entry = stack.pop();
    if (entry.kind === 'frames') {
      const res = frameSteps(doc, author, entry, 'redo');
      if (res.reason) return { ...res, redid: null };
      doc.history.push(entry);
      return { ...res, redid: entry.label };
    }
    const res = replay(doc, author, entry, 'redo');
    if (!res) continue;
    entry.n = ++doc.seq; // re-applied now, so later edits by others count from here
    doc.history.push(entry);
    return { ...res, redid: entry.label };
  }
  return { changed: 0, version: doc.version, redid: null };
}


// ---------- frame undo ----------
// Frame changes (add, remove, move, timing) and the loop setting go on the author's history as one
// "frames" entry of steps, so one request (or "All frames") is one undo step. Rule when someone else
// has changed the frame since: an undo or redo that would DELETE a frame is refused if another
// person has edited that frame since (their pixels, timing or position would go with it), and one
// that would set timing or loop is refused if the value is no longer what this step left. A refused
// step is dropped from the history with a reason, so the next undo goes on to the edit before it.
// Moves never refuse: putting a frame back where it was loses nobody's work.
const SNAPSHOT_CELLS = 2_000_000; // removed frames kept for undo, in pixels across all layers: the side file's big part
const timingOf = f => (Number.isInteger(f.ticks) ? { duration: f.duration, ticks: f.ticks } : { duration: f.duration });
const sameTiming = (a, b) => a.duration === b.duration && (a.ticks ?? null) === (b.ticks ?? null);
function setTiming(f, t) { f.duration = t.duration; if (Number.isInteger(t.ticks)) f.ticks = t.ticks; else delete f.ticks; }
const touchesFrame = (e, id) => e.frame === id || (e.steps || []).some(s => s.id === id);
const snapshotCells = e => (e.steps || []).reduce((n, s) => n + (s.frame ? Object.values(s.frame.cels).reduce((m, c) => m + c.length, 0) : 0), 0);
function pushFrameEntry(doc, author, label, steps) {
  if (!steps.length) return;
  doc.history.push({ author, label, kind: 'frames', steps, n: ++doc.seq });
  if (doc.history.length > HISTORY) doc.history.shift();
  doc.redo.delete(author); // a fresh edit ends the redo trail
  trimSnapshots(doc);
}
// Keep the newest removed frames up to the budget; older entries that hold one are forgotten.
function trimSnapshots(doc) {
  const all = [...doc.history.map(e => [e, doc.history]), ...[...doc.redo.values()].flatMap(st => st.map(e => [e, st]))]
    .filter(([e]) => e.kind === 'frames').sort((a, b) => (b[0].n || 0) - (a[0].n || 0));
  let total = 0;
  for (const [e, list] of all) { total += snapshotCells(e); if (total > SNAPSHOT_CELLS && snapshotCells(e)) list.splice(list.indexOf(e), 1); }
}
// Cels on disk as [slot, run, slot, run, ...]: a mostly empty frame packs to a few numbers.
function rle(c) { const out = []; for (let i = 0; i < c.length;) { let j = i; while (j < c.length && c[j] === c[i]) j++; out.push(c[i], j - i); i = j; } return out; }
function unrle(r) { const out = []; for (let i = 0; i < r.length; i += 2) for (let k = 0; k < r[i + 1]; k++) out.push(r[i]); return out; }
const mapFrameSteps = (e, fn) => (e && e.kind === 'frames' ? { ...e, steps: e.steps.map(s => (s.frame ? { ...s, frame: { ...s.frame, cels: Object.fromEntries(Object.entries(s.frame.cels).map(([k, c]) => [k, fn(c)])) } } : s)) } : e);
const packEntry = e => mapFrameSteps(e, rle), unpackEntry = e => mapFrameSteps(e, unrle);

function frameSteps(doc, author, entry, dir) {
  const steps = dir === 'undo' ? [...entry.steps].reverse() : entry.steps;
  const plan = [];
  let frameCount = doc.frames.length;
  const refuse = why => ({ changed: 0, version: doc.version, reason: `${why} so ${dir === 'undo' ? 'undoing' : 'redoing'} it would overwrite their work. Left as it is; ${dir === 'undo' ? 'undo again to go on to your edit before it' : 'that step is dropped'}.` });
  // Check every step first, so the entry is done whole or not at all.
  for (const s of steps) {
    const f = s.id ? doc.frames.find(x => x.id === s.id) : null, at = f ? frameIndex(doc, f) : -1;
    const act = s.t === 'add' ? (dir === 'undo' ? 'delete' : 'insert') : s.t === 'remove' ? (dir === 'undo' ? 'insert' : 'delete') : s.t;
    const [from, to] = dir === 'undo' ? [s.after, s.before] : [s.before, s.after];
    if (act === 'delete') {
      if (!f) continue; // someone else already deleted it
      const other = doc.history.find(e => e.author !== author && (e.n || 0) > (entry.n || 0) && touchesFrame(e, s.id));
      if (other) return refuse(`Frame ${at + 1} has been changed by ${other.author} since,`);
      if (frameCount === 1) return { changed: 0, version: doc.version, reason: 'That would delete the only frame. Add another first.' };
      frameCount--;
    } else if (act === 'insert') {
      if (f || !s.frame) continue;
      if (frameCount >= MAX_FRAMES) return { changed: 0, version: doc.version, reason: `A sprite can have at most ${MAX_FRAMES} frames.` };
      frameCount++;
    } else if (act === 'move' || act === 'timing') {
      if (!f) continue;
      if (act === 'timing' && !sameTiming(timingOf(f), from)) return refuse(`Frame ${at + 1}'s timing has been changed since,`);
    } else if (act === 'loop' && (doc.loop ?? null) !== (from ?? null)) return refuse('How the animation plays has been changed since,');
    plan.push([s, act, to]);
  }
  for (const [s, act, to] of plan) {
    const f = doc.frames.find(x => x.id === s.id);
    if (act === 'delete') { s.index = frameIndex(doc, f); doc.frames.splice(s.index, 1); s.frame = f; }
    if (act === 'insert') {
      const fr = s.frame; delete s.frame;
      for (const k of Object.keys(fr.cels)) if (!doc.layers.some(l => l.id === k) || fr.cels[k].length !== doc.width * doc.height) delete fr.cels[k]; // that layer is gone since
      doc.frames.splice(Math.min(s.index, doc.frames.length), 0, fr);
    }
    if (act === 'move') { doc.frames.splice(frameIndex(doc, f), 1); doc.frames.splice(Math.min(dir === 'undo' ? s.from : s.to, doc.frames.length), 0, f); }
    if (act === 'timing') setTiming(f, to);
    if (act === 'loop') doc.loop = to;
  }
  entry.n = ++doc.seq; // applied (or taken back) now: edits by others count from here
  if (!plan.length) return { changed: 0, version: doc.version, frames: doc.frames.length };
  record(doc, author, `${dir === 'undo' ? 'undid' : 'redid'} ${entry.label === 'loop' ? 'a change to how the animation plays' : 'a frame change'}`);
  structureChanged(doc, author, dir);
  return { changed: plan.length, version: doc.version, frames: doc.frames.length };
}

// ---------- layer and frame structure ----------
const WHY_WORDS = { resize: 'resized the sprite', clear: 'cleared the sprite', frames: 'changed the frames', layers: 'changed the layers',
  accept: 'accepted a draft', reject: 'rejected a draft', draft: 'started a draft', refs: 'changed the references', crop: 'cropped a reference', grid: 'changed the tile grid', loop: 'changed how the animation plays' };
function structureChanged(doc, author, why) { if (author && WHY_WORDS[why]) record(doc, author, WHY_WORDS[why]); doc.version++; doc.updatedAt = Date.now(); save(doc); resetAll(doc, author, why); broadcastAll('docs', docList()); }
function layerOp(doc, b, author) {
  const out = {};
  if (b.add !== undefined) {
    if (doc.layers.filter(l => !l.draft).length >= MAX_LAYERS) throw httpError(400, `A sprite can have at most ${MAX_LAYERS} layers.`);
    const name = String((b.add && b.add.name) || `Layer ${doc.layers.filter(l => !l.draft).length + 1}`).slice(0, 40);
    const layer = { id: newId('l'), name, visible: true, locked: false, opacity: 1 };
    const above = b.add && b.add.above !== undefined ? doc.layers.indexOf(findLayer(doc, b.add.above)) : doc.layers.findIndex(l => l.draft) - 1;
    doc.layers.splice(above < 0 ? doc.layers.filter(l => !l.draft).length : above + 1, 0, layer);
    out.layer = layer.id;
  }
  if (b.duplicate !== undefined) {
    const src = findLayer(doc, b.duplicate);
    const layer = { ...src, id: newId('l'), name: `${src.name} copy`.slice(0, 40), draft: undefined, target: undefined };
    doc.layers.splice(doc.layers.indexOf(src) + 1, 0, layer);
    for (const f of doc.frames) if (f.cels[src.id]) f.cels[layer.id] = f.cels[src.id].slice();
    out.layer = layer.id;
  }
  if (b.set) {
    const l = findLayer(doc, b.set.id);
    if (b.set.name !== undefined) l.name = String(b.set.name).trim().slice(0, 40) || l.name;
    if (b.set.visible !== undefined) l.visible = !!b.set.visible;
    if (b.set.locked !== undefined) l.locked = !!b.set.locked;
    if (b.set.opacity !== undefined) l.opacity = Math.max(0, Math.min(1, Number(b.set.opacity)));
  }
  if (b.move) { // {id, to}: new index, 0 is the bottom
    const l = findLayer(doc, b.move.id), to = Math.max(0, Math.min(doc.layers.length - 1, Number(b.move.to)));
    doc.layers.splice(doc.layers.indexOf(l), 1); doc.layers.splice(to, 0, l);
  }
  if (b.merge !== undefined || b.accept !== undefined) { // merge a layer down, or accept a draft into its target
    const src = findLayer(doc, b.merge ?? b.accept);
    const into = src.draft ? findLayer(doc, src.target) : doc.layers[doc.layers.indexOf(src) - 1];
    if (!into) throw httpError(400, 'There is no layer below to merge into.');
    if (into.locked) throw httpError(409, `The layer "${into.name}" is locked. Unlock it first.`);
    for (const f of doc.frames) {
      const s = f.cels[src.id];
      if (!s) continue;
      const d = celOf(doc, f, into, true);
      for (let i = 0; i < s.length; i++) if (s[i] !== EMPTY) d[i] = s[i];
    }
    removeLayer(doc, src);
    out.layer = into.id;
  }
  if (b.remove !== undefined || b.reject !== undefined) {
    const l = findLayer(doc, b.remove ?? b.reject);
    if (!l.draft && doc.layers.filter(x => !x.draft).length === 1) throw httpError(400, 'This is the only layer. Add another before deleting it.');
    removeLayer(doc, l);
  }
  structureChanged(doc, author, b.accept !== undefined ? 'accept' : b.reject !== undefined ? 'reject' : 'layers');
  return { ...out, layers: doc.layers };
}
function removeLayer(doc, l) {
  doc.layers.splice(doc.layers.indexOf(l), 1);
  for (const f of doc.frames) delete f.cels[l.id];
  for (const d of doc.layers.filter(x => x.draft && x.target === l.id)) removeLayer(doc, d);
  doc.history = doc.history.filter(h => h.layer !== l.id);
}
function frameOp(doc, b, author) {
  const out = {}, steps = [];
  if (b.add !== undefined) { // {after?, copy?}: a new frame after `after` (default: the last), empty or a copy
    if (doc.frames.length >= MAX_FRAMES) throw httpError(400, `A sprite can have at most ${MAX_FRAMES} frames.`);
    const a = b.add === true ? {} : b.add || {}, after = a.after === undefined ? doc.frames.length - 1 : Number(a.after);
    const src = doc.frames[after] || doc.frames[doc.frames.length - 1];
    const from = typeof a.copy === 'number' ? doc.frames[a.copy] : a.copy ? src : null;
    if (typeof a.copy === 'number' && !from) throw httpError(404, `No frame ${a.copy} to copy.`);
    const f = { id: newId('f'), duration: (from || src) ? (from || src).duration : 150, cels: {} };
    if ((from || src) && Number.isInteger((from || src).ticks)) f.ticks = (from || src).ticks;
    if (from) for (const [k, c] of Object.entries(from.cels)) f.cels[k] = c.slice();
    doc.frames.splice(after + 1, 0, f);
    out.frame = after + 1;
    steps.push({ t: 'add', id: f.id, index: after + 1 });
  }
  // set: one {index, duration | ticks} or a list of them; setAll: {duration | ticks} for every frame. One undo step either way.
  const sets = [...(Array.isArray(b.set) ? b.set : b.set ? [b.set] : []), ...(b.setAll ? doc.frames.map((_, index) => ({ ...b.setAll, index })) : [])];
  const timings = sets.map(st => { // worked out for every frame before any changes, so a bad value changes nothing
    const f = findFrame(doc, st.index);
    let t = timingOf(f);
    if (st.duration !== undefined) t = { duration: Math.max(10, Math.min(10000, Math.round(Number(st.duration) || 100))) };
    if (st.ticks !== undefined) { // whole 60 Hz display ticks: 4 = 15 fps, 5 = 12 fps, 6 = 10 fps; hold a pose with more
      const n = Number(st.ticks);
      if (!Number.isInteger(n) || n < 1 || n > 600) throw httpError(400, 'ticks is a whole number of 60 Hz ticks, from 1 to 600 (4 = 15 fps, 5 = 12 fps, 6 = 10 fps).');
      t = { duration: exporter.msOfTicks(n), ticks: n };
    }
    return [f, t];
  });
  for (const [f, t] of timings) {
    const before = timingOf(f);
    if (sameTiming(before, t)) continue;
    const prev = steps.find(s => s.t === 'timing' && s.id === f.id); // the same frame twice in one list: one step
    setTiming(f, t);
    if (prev) prev.after = t; else steps.push({ t: 'timing', id: f.id, before, after: t });
  }
  if (b.move) {
    const f = findFrame(doc, b.move.from), to = Math.max(0, Math.min(doc.frames.length - 1, Number(b.move.to))), from = doc.frames.indexOf(f);
    doc.frames.splice(from, 1); doc.frames.splice(to, 0, f);
    if (from !== to) steps.push({ t: 'move', id: f.id, from, to });
  }
  if (b.remove !== undefined) {
    if (doc.frames.length === 1) throw httpError(400, 'This is the only frame. Add another before deleting it.');
    const f = findFrame(doc, b.remove), index = doc.frames.indexOf(f);
    doc.frames.splice(index, 1);
    // its pixel steps stay in the history: they skip while it is gone and apply again once undo brings it back
    steps.push({ t: 'remove', id: f.id, index, frame: f });
  }
  pushFrameEntry(doc, author, 'frames', steps);
  structureChanged(doc, author, 'frames');
  return { ...out, frames: doc.frames.map(f => ({ id: f.id, duration: f.duration, ticks: exporter.ticksOf(f) })) };
}

// ---------- Lospec ----------
// A starter list for the picker; any other Lospec name still loads by typing it.
const LOSPEC_PICKS = ['pico-8', 'sweetie-16', 'dawnbringer-16', 'na16', 'dawnbringer-32', 'endesga-32', 'apollo', 'fantasy-24',
  'resurrect-64', 'endesga-64', 'aap-64', 'slso8', 'nyx8', 'ammo-8', 'rust-gold-8', 'oil-6', 'twilight-5', '1bit-monitor-glow'];
const lospecCache = new Map();
async function lospec(slugName) {
  if (!/^[a-z0-9-]{1,60}$/.test(slugName)) throw httpError(400, 'A Lospec palette name looks like "endesga-32".');
  if (lospecCache.has(slugName)) return lospecCache.get(slugName);
  const file = path.join(DATA, 'lospec', slugName + '.json');
  let pal = null;
  try { pal = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!pal) {
    const r = await fetch(`https://lospec.com/palette-list/${slugName}.json`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (!r || !r.ok) throw httpError(404, `Lospec has no palette called "${slugName}". Copy the name from its lospec.com/palette-list address.`);
    const j = await r.json();
    pal = { slug: slugName, name: j.name || slugName, author: j.author || null, colors: (j.colors || []).map(color).filter(Boolean) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(pal));
  }
  lospecCache.set(slugName, pal);
  return pal;
}

// ---------- palette ----------
function remapAll(doc, fn) {
  for (const [f, k] of allCels(doc)) f.cels[k] = f.cels[k].map(s => (s === EMPTY ? EMPTY : fn(s)));
}
const cloneCels = doc => doc.frames.map(f => Object.fromEntries(Object.entries(f.cels).map(([k, c]) => [k, c.slice()])));
async function paletteOp(doc, b) {
  const changes = !b.nested && (b.set || b.add !== undefined || b.remove !== undefined || b.insert || b.lospec || b.colors || (b.ramp && b.ramp.insert) || (b.swap && !b.swap.copy));
  const before = changes ? { palette: doc.palette.slice(), cels: cloneCels(doc) } : null;
  if (b.locked !== undefined) doc.locked = !!b.locked;
  if (b.set) { // {index, color}: recolours every pixel in that slot
    const { index } = b.set, hex = color(b.set.color ?? b.set.colour);
    if (!Number.isInteger(index) || index < 0 || index >= doc.palette.length) throw httpError(400, `Palette slot ${index} does not exist.`);
    if (hex === null) throw httpError(400, 'A palette slot needs a colour. To clear its pixels, remove the slot.');
    doc.palette[index] = hex;
  }
  if (b.insert) insertColours(doc, b.insert.at, b.insert.colors); // {at, colors}: a ramp lands next to its base colour instead of at the end
  let rampOut = null;
  if (b.ramp) { // {base, steps, lightness?, step?, hueShift?, chroma?, insert?}: an OKLCH ramp with even lightness steps
    const r = b.ramp, baseSlot = typeof r.base === 'number' ? r.base : doc.palette.indexOf(color(r.base));
    if (typeof r.base === 'number' && !doc.palette[r.base]) throw httpError(400, `Palette slot ${r.base} does not exist.`);
    const base = typeof r.base === 'number' ? doc.palette[r.base] : color(r.base);
    if (!base) throw httpError(400, 'ramp needs a base: a #hex colour or a palette slot.');
    rampOut = colour.ramp(base.slice(0, 7), { steps: r.steps === undefined ? 5 : Number(r.steps), lightness: r.lightness, step: r.step, hueShift: r.hueShift, chroma: r.chroma });
    if (r.insert) { // darks before the base and lights after it, so Shade steps through them in order
      const cs = rampOut.colors, k = rampOut.baseIndex;
      if (baseSlot < 0) insertColours(doc, doc.palette.length, cs);
      else if (rampOut.exactBase) { insertColours(doc, baseSlot + 1, cs.slice(k + 1)); insertColours(doc, baseSlot, cs.slice(0, k)); }
      else insertColours(doc, baseSlot + 1, cs);
      rampOut.slots = cs.map(h => doc.palette.indexOf(h));
    }
  }
  if (rampOut && !b.ramp.insert && !changes && b.locked === undefined) return { palette: doc.palette, locked: doc.locked, version: doc.version, ramp: rampOut }; // a preview: nothing changed
  let swapOut = null;
  if (b.swap && !b.swap.copy) { // {from: [slots], to: [hex]}: recolour those slots in place (a faction or variant)
    const map = swapMap(doc, b.swap);
    for (const [slot, hex] of map) doc.palette[slot] = hex;
    swapOut = { swapped: map.size };
  }
  if (b.add !== undefined) {
    if (doc.palette.length >= MAX_COLOURS) throw httpError(400, `The palette is full (${MAX_COLOURS} colours).`);
    const hex = color(b.add);
    if (hex && !doc.palette.includes(hex)) doc.palette.push(hex);
  }
  if (Array.isArray(b.remove)) { // several merges: [{slot, into?}] or [slot, ...], applied from the highest slot down
    const list = b.remove.map(x => (typeof x === 'number' ? { slot: x, into: b.into } : x)).sort((p, q) => q.slot - p.slot);
    let into = list.map(x => x.into ?? EMPTY);
    for (let n = 0; n < list.length; n++) {
      await paletteOp(doc, { remove: list[n].slot, into: into[n], author: b.author, nested: true });
      into = into.map(t => (t > list[n].slot ? t - 1 : t)); // later targets shift down once a lower slot goes
    }
  } else if (b.remove !== undefined) { // {remove: index, into?: index}: its pixels move to `into`, or are cleared
    const r = b.remove, into = b.into ?? EMPTY;
    if (!Number.isInteger(r) || r < 0 || r >= doc.palette.length) throw httpError(400, `Palette slot ${r} does not exist.`);
    if (into === r) throw httpError(400, 'A slot cannot be merged into itself.');
    doc.palette.splice(r, 1);
    const target = into === EMPTY ? EMPTY : into > r ? into - 1 : into;
    remapAll(doc, s => (s === r ? target : s > r ? s - 1 : s));
    doc.history = []; doc.redo.clear(); // slot numbers moved, so older pixel steps no longer line up
    resetAll(doc);
  }
  if (b.lospec || b.colors) { // replace or extend the palette; with replace, pixels snap to the nearest new colour
    const incoming = b.lospec ? (await lospec(b.lospec)).colors : b.colors;
    const hexes = [...new Set(incoming.map(color).filter(Boolean))].slice(0, MAX_COLOURS);
    if (!hexes.length) throw httpError(400, 'That palette has no colours.');
    if (b.mode === 'append') {
      for (const h of hexes) if (!doc.palette.includes(h) && doc.palette.length < MAX_COLOURS) doc.palette.push(h);
    } else {
      const remap = doc.palette.map(h => nearest(hexes, h));
      doc.palette = hexes;
      remapAll(doc, s => remap[s]);
      doc.history = []; doc.redo.clear();
      resetAll(doc);
    }
  }
  doc.version++;
  if (before) { // one undo step that puts the palette and every pixel back, while nobody has edited since
    doc.history.push({ author: b.author || 'anonymous', label: 'palette', kind: 'palette', before, after: doc.version });
    if (doc.history.length > HISTORY) doc.history.shift();
    doc.redo.delete(b.author || 'anonymous');
  }
  record(doc, b.author || 'anonymous', b.lospec ? `loaded the palette ${b.lospec}` : 'changed the palette');
  paletteChanged(doc);
  return { palette: doc.palette, locked: doc.locked, version: doc.version, ...(rampOut ? { ramp: rampOut } : {}), ...(swapOut || {}) };
}
function insertColours(doc, at, colors) {
  const hexes = [...new Set((colors || []).map(color).filter(Boolean))].filter(h => !doc.palette.includes(h));
  at = Math.max(0, Math.min(doc.palette.length, Number(at)));
  if (doc.palette.length + hexes.length > MAX_COLOURS) throw httpError(400, `That would pass ${MAX_COLOURS} colours.`);
  if (!hexes.length) return;
  doc.palette.splice(at, 0, ...hexes);
  remapAll(doc, s => (s >= at ? s + hexes.length : s));
  doc.history = []; doc.redo.clear();
  resetAll(doc);
}
// A recolouring as Map(slot -> hex), from {from: [slots], to: [hex]} or a map {slot or "#hex": "#hex"}.
function swapMap(doc, spec) {
  const out = new Map(), slotFor = k => {
    const n = typeof k === 'number' || /^\d+$/.test(k) ? Number(k) : doc.palette.indexOf(color(k));
    if (!Number.isInteger(n) || n < 0 || n >= doc.palette.length) throw httpError(400, `${JSON.stringify(k)} is not a colour in this palette (slot number or one of its #hex colours).`);
    return n;
  };
  const toHex = v => { const h = color(v); if (!h) throw httpError(400, 'A swap needs a colour to change to, not a clear.'); return h; };
  if (spec.map) for (const [k, v] of Object.entries(spec.map)) out.set(slotFor(k), toHex(v));
  else {
    if (!Array.isArray(spec.from) || !Array.isArray(spec.to) || spec.from.length !== spec.to.length || !spec.from.length)
      throw httpError(400, 'swap needs from: [slots] and to: [colours] of the same length.');
    spec.from.forEach((k, i) => out.set(slotFor(k), toHex(spec.to[i])));
  }
  return out;
}
// A recoloured copy of a sprite: same pixels and frames (drafts left out), new palette colours.
function variantOf(doc, name, map, author, projectRef) {
  const project = projectRef === undefined ? projectOf(doc) : projects.resolve(projectRef);
  const nm = String(name || `${doc.name} variant`).trim().slice(0, 60) || `${doc.name} variant`;
  const layers = doc.layers.filter(l => !l.draft).map(l => ({ ...l }));
  const keep = new Set(layers.map(l => l.id));
  const frames = doc.frames.map(f => ({ ...f, cels: Object.fromEntries(Object.entries(f.cels).filter(([k]) => keep.has(k)).map(([k, c]) => [k, c.slice()])) }));
  const palette = doc.palette.slice();
  for (const [slot, hex] of map) palette[slot] = hex;
  const copy = makeDoc({ id: slug(nm), name: nm, width: doc.width, height: doc.height, palette, locked: doc.locked, layers, frames, grid: doc.grid, refs: doc.refs.slice(), refCrops: { ...doc.refCrops }, loop: doc.loop, project });
  record(copy, author, `made this as a recoloured copy of "${doc.name}"`);
  save(copy); broadcastAll('docs', docList()); if (project) broadcastAll('projects', projectList());
  return { id: copy.id, name: copy.name, project, swapped: map.size, palette: copy.palette };
}

// ---------- activity (per sprite, kept with the sprite) ----------
function record(doc, author, text) {
  const item = { author, text, at: Date.now() };
  doc.activity.push(item);
  if (doc.activity.length > 60) doc.activity.splice(0, doc.activity.length - 60);
  broadcast(doc, 'activity', item);
}
const OP_WORDS = { gradient: 'drew a gradient', stroke: 'painted', shade: 'shaded', move: 'moved a selection', pixels: 'painted', rect: 'drew a box', line: 'drew a line', fill: 'filled', rows: 'painted a sprite', ellipse: 'drew an ellipse', undo: 'undid an edit', redo: 'redid an edit' };

// ---------- notes: short shared comments on a sprite, optionally pinned to a pixel of a frame ----------
// Kept with the sprite (not undo steps). A pin stores the frame's id, so moving frames keeps it on
// the right one; the frame index is worked out when the notes are sent (null if that frame is gone).
const MAX_NOTES = 300, NOTE_CHARS = 500;
function notesOf(doc) {
  return doc.notes.map(n => ({ ...n, pin: n.pin ? { x: n.pin.x, y: n.pin.y, frame: (i => (i < 0 ? null : i))(doc.frames.findIndex(f => f.id === n.pin.frameId)), frameId: n.pin.frameId } : null }));
}
function noteOp(doc, b, author) {
  const find = id => { const n = doc.notes.find(x => x.id === id); if (!n) throw httpError(404, `No note ${JSON.stringify(id)} on this sprite. GET notes lists them.`); return n; };
  let note = null, words;
  if (b.add !== undefined) {
    const a = typeof b.add === 'string' ? { text: b.add } : b.add || {};
    const textIn = String(a.text ?? '').trim();
    if (!textIn) throw httpError(400, 'A note needs text: {"add": {"text": "...", "x"?, "y"?, "frame"?}}.');
    if (textIn.length > NOTE_CHARS) throw httpError(400, `A note is at most ${NOTE_CHARS} characters; this one has ${textIn.length}. Split it, or say less.`);
    let pin = null;
    if (a.x !== undefined || a.y !== undefined) {
      const x = Number(a.x), y = Number(a.y);
      if (!inBounds(doc, x, y)) throw httpError(400, `A pin is a pixel inside the ${doc.width}x${doc.height} sprite: whole numbers x 0-${doc.width - 1}, y 0-${doc.height - 1}.`);
      pin = { x, y, frameId: findFrame(doc, a.frame).id };
    }
    if (doc.notes.length >= MAX_NOTES) {
      const old = doc.notes.findIndex(n => n.resolved);
      if (old < 0) throw httpError(409, `This sprite has ${MAX_NOTES} open notes. Resolve or delete some first.`);
      doc.notes.splice(old, 1); // the oldest resolved note makes room
    }
    note = { id: newId('n'), text: textIn, author, at: Date.now(), pin, resolved: false };
    doc.notes.push(note);
    words = pin ? `left a note at ${pin.x}, ${pin.y}` : 'left a note';
  } else if (b.resolve !== undefined) {
    note = find(b.resolve);
    const on = b.resolved !== false;
    Object.assign(note, on ? { resolved: true, resolvedBy: author, resolvedAt: Date.now() } : { resolved: false, resolvedBy: undefined, resolvedAt: undefined });
    words = on ? `resolved ${note.author === author ? 'their' : `${note.author}'s`} note` : 'reopened a note';
  } else if (b.delete !== undefined) {
    note = find(b.delete);
    doc.notes = doc.notes.filter(n => n !== note);
    words = 'deleted a note';
  } else throw httpError(400, 'notes takes {"add": {"text", "x"?, "y"?, "frame"?}}, {"resolve": id, "resolved"?: false} or {"delete": id}.');
  record(doc, author, words);
  doc.updatedAt = Date.now(); save(doc);
  const list = notesOf(doc);
  broadcast(doc, 'notes', { notes: list, author });
  return { note: list.find(n => n.id === note.id) || { ...note, deleted: true }, notes: list };
}

// ---------- presence + events ----------
function touch(doc, author, i, kind, extra = {}) {
  const old = doc.presence.get(author) || {};
  doc.presence.set(author, { ...old, author, x: i % doc.width, y: Math.floor(i / doc.width), kind, at: Date.now(), ...extra });
  broadcast(doc, 'presence', [...doc.presence.values()]);
}
function sse(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function broadcast(doc, event, data) { for (const res of doc.clients) sse(res, event, data); }
function broadcastAll(event, data) { for (const res of allClients) sse(res, event, data); }
// framesMoved: set once the maps are made, so a tileset's maps follow its frames when they move or go
let framesMoved = null;
function resetAll(doc, author, why) { broadcast(doc, 'reset', { ...state(doc), author, why }); if (framesMoved) framesMoved(doc, author); }
setInterval(() => {
  for (const res of allClients) res.write(': ping\n\n');
  const now = Date.now();
  for (const doc of docs.values()) {
    let gone = false;
    for (const [k, p] of doc.presence) if (now - p.at > 5 * 60_000) { doc.presence.delete(k); gone = true; }
    if (gone) broadcast(doc, 'presence', [...doc.presence.values()]);
  }
}, 20_000);

// ---------- views ----------
function rowsOf(doc, slots) {
  const out = [];
  for (let y = 0; y < doc.height; y++) {
    const row = [];
    for (let x = 0; x < doc.width; x++) { const s = slots[y * doc.width + x]; row.push(s === EMPTY ? null : doc.palette[s] ?? null); }
    out.push(row);
  }
  return out;
}
function state(doc) {
  const flat = composite(doc, doc.frames[0]), lp = exporter.loopOf(doc);
  return { id: doc.id, name: doc.name, width: doc.width, height: doc.height, version: doc.version, updatedAt: doc.updatedAt, project: projectOf(doc),
    palette: doc.palette, locked: doc.locked, grid: doc.grid, layers: doc.layers, refs: doc.refs, refCrops: doc.refCrops, notes: notesOf(doc), ...lp,
    loopWarning: exporter.loopWarning(doc.name, lp.loop), // a mode against the animation rule (a walk that ping-pongs)
    frames: doc.frames.map(f => ({ ...f, ticks: exporter.ticksOf(f) })),
    pixels: flat, rows: rowsOf(doc, flat) }; // pixels/rows: frame 0, all visible layers
}
function viewSlots(doc, url) {
  const frame = findFrame(doc, url.searchParams.get('frame') ?? undefined);
  const lref = url.searchParams.get('layer');
  if (lref === null) return { frame, slots: composite(doc, frame), label: 'all visible layers' };
  const layer = findLayer(doc, /^\d+$/.test(lref) ? Number(lref) : lref);
  return { frame, slots: composite(doc, frame, { only: layer }), label: `layer "${layer.name}"` };
}
function text(doc, url) {
  const { frame, slots, label } = viewSlots(doc, url);
  const rulers = url.searchParams.get('rulers') !== '0';
  const used = new Set(slots.filter(s => s !== EMPTY));
  const fi = frameIndex(doc, frame);
  const layerList = doc.layers.map((l, i) => `${i}:${l.name}${l.draft ? ' (draft)' : ''}${l.visible ? '' : ' (hidden)'}${l.locked ? ' (locked)' : ''}`).join(', ');
  const head = [`# ${doc.name} (${doc.id}) ${doc.width}x${doc.height} v${doc.version}, ${doc.palette.length} colours${doc.locked ? ', locked' : ''}`,
    `# frame ${fi} of ${doc.frames.length} (${frame.duration} ms), ${label}. Layers bottom to top: ${layerList}`,
    ...(doc.grid ? [`# tile grid: ${doc.grid} px (keep tiles and parts on these lines)`] : []),
    `# '.' empty. x runs right, y runs down, from 0. Send rows back without a legend and these letters mean the same colours.`];
  doc.palette.forEach((h, i) => head.push(`${GLYPHS[i] || '?'}=${h}${used.has(i) ? '' : '  (unused)'}`));
  const body = [];
  const pad = String(doc.height - 1).length;
  if (rulers) {
    const tens = [], ones = [];
    for (let x = 0; x < doc.width; x++) { tens.push(x % 10 === 0 ? String(Math.floor(x / 10) % 10) : ' '); ones.push(String(x % 10)); }
    body.push((' '.repeat(pad + 1) + tens.join('')).trimEnd(), ' '.repeat(pad + 1) + ones.join(''));
  }
  for (let y = 0; y < doc.height; y++) {
    let line = '';
    for (let x = 0; x < doc.width; x++) { const s = slots[y * doc.width + x]; line += s === EMPTY ? '.' : GLYPHS[s] || '?'; }
    body.push(rulers ? String(y).padStart(pad) + ' ' + line : line);
  }
  return head.join('\n') + '\n\n' + body.join('\n') + '\n';
}
// RGBA pixels of one frame, blending visible layers with their opacity.
function rgbaFrame(doc, frame, { only = null, drafts = true } = {}) {
  const n = doc.width * doc.height, out = new Uint8ClampedArray(n * 4);
  const cols = doc.palette.map(h => [...rgb(h), h.length === 9 ? parseInt(h.slice(7, 9), 16) : 255]);
  for (const l of doc.layers) {
    if (only ? l !== only : (!l.visible || (l.draft && !drafts))) continue;
    const c = frame.cels[l.id];
    if (!c) continue;
    const op = only ? 1 : l.opacity ?? 1;
    for (let i = 0; i < n; i++) {
      const s = c[i];
      if (s === EMPTY || !cols[s]) continue;
      const [r, g, b, a0] = cols[s], a = (a0 / 255) * op, o = i * 4, da = out[o + 3] / 255, oa = a + da * (1 - a);
      if (oa <= 0) continue;
      out[o] = (r * a + out[o] * da * (1 - a)) / oa; out[o + 1] = (g * a + out[o + 1] * da * (1 - a)) / oa;
      out[o + 2] = (b * a + out[o + 2] * da * (1 - a)) / oa; out[o + 3] = oa * 255;
    }
  }
  return out;
}
function encodePng(W, H, getPixel) {
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    for (let x = 0; x < W; x++) { const o = y * (W * 4 + 1) + 1 + x * 4; getPixel(x, y, raw, o); }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const clampScale = s => Math.max(1, Math.min(64, Math.floor(Number(s)) || 1));
function png(doc, url) {
  const scale = clampScale(url.searchParams.get('scale') || 1), grid = url.searchParams.has('grid');
  const { frame } = viewSlots(doc, url);
  const lref = url.searchParams.get('layer');
  const px = rgbaFrame(doc, frame, lref === null ? {} : { only: findLayer(doc, /^\d+$/.test(lref) ? Number(lref) : lref) });
  const bg = url.searchParams.get('bg') ? rgb(color(url.searchParams.get('bg').startsWith('#') ? url.searchParams.get('bg') : '#' + url.searchParams.get('bg'))) : null;
  return encodePng(doc.width * scale, doc.height * scale, (x, y, raw, o) => {
    const i = (Math.floor(y / scale) * doc.width + Math.floor(x / scale)) * 4;
    if (bg) { const a = px[i + 3] / 255; raw[o] = px[i] * a + bg[0] * (1 - a); raw[o + 1] = px[i + 1] * a + bg[1] * (1 - a); raw[o + 2] = px[i + 2] * a + bg[2] * (1 - a); raw[o + 3] = 255; return; }
    if (grid && scale >= 4 && (x % scale === 0 || y % scale === 0)) { raw[o] = 128; raw[o + 1] = 128; raw[o + 2] = 128; raw[o + 3] = 90; }
    if (px[i + 3]) { raw[o] = px[i]; raw[o + 1] = px[i + 1]; raw[o + 2] = px[i + 2]; raw[o + 3] = px[i + 3]; }
  });
}
// Sprite sheet: every frame in a grid (one row unless ?columns=), plus Aseprite-style JSON. pad=
// spaces the cells, extrude= repeats each cell's border pixels outward, scale= is whole numbers only.
// The layout lives in lib/export.js.
function sheetLayout(doc, url) { return exporter.sheetLayout(doc.width, doc.height, doc.frames.length, exporter.sheetOptions(url, doc.frames.length)); }
function sheetPng(doc, url) {
  const L = sheetLayout(doc, url);
  return encodePng(L.W, L.H, exporter.sheetPixel(L, doc.frames.map(f => rgbaFrame(doc, f, { drafts: false }))));
}
function sheetJson(doc, url) { return exporter.sheetData(doc, sheetLayout(doc, url), url.searchParams.get('image') || undefined); }
// Godot 4 SpriteFrames for the same sheet (same pad/extrude/scale). texture= sets the res:// path.
function godotTres(doc, url) {
  const tex = url.searchParams.get('texture') || `res://${doc.id}-sheet.png`;
  if (!/^res:\/\/[\w./ -]+\.png$/.test(tex)) throw httpError(400, 'texture is a res:// path to a .png, e.g. res://sprites/hero-sheet.png.');
  return exporter.godotTres(doc, sheetLayout(doc, url), tex);
}
// A frame scaled up by the smallest whole number that makes both sides at least min= px (512):
// big enough that a chat or social site re-encodes it without blurring the pixels.
function previewPng(doc, url) {
  const min = exporter.intParam(url, 'min', { min: 16, max: 4096, def: 512 });
  const scale = exporter.previewScale(doc.width, doc.height, min);
  const u = new URL(url); u.searchParams.set('scale', String(scale)); u.searchParams.delete('grid');
  return png(doc, u);
}

// Animated GIF from the palette itself (drafts left out). The slot after the palette is transparent.
function gif(doc, url) {
  const scale = exporter.intParam(url, 'scale', { min: 1, max: 64, def: 1 }), W = doc.width * scale, H = doc.height * scale;
  const { loop } = exporter.loopOf(doc);
  const pal = doc.palette.length ? doc.palette : ['#000000'];
  const trans = pal.length < 256 ? pal.length : -1;
  let bits = 1; while ((1 << bits) < pal.length + (trans >= 0 ? 1 : 0)) bits++;
  const out = [];
  const u16 = v => out.push(v & 255, (v >> 8) & 255);
  out.push(...Buffer.from('GIF89a')); u16(W); u16(H); out.push(0xf0 | (bits - 1), 0, 0);
  for (let i = 0; i < (1 << bits); i++) { const h = pal[i]; out.push(...(h ? rgb(h) : [0, 0, 0])); }
  if (loop !== 'once') out.push(0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 0x03, 0x01, 0, 0, 0); // loop forever (once: plays through and stops on the last frame)
  const minCode = Math.max(2, bits);
  for (const f of exporter.playOrder(doc.frames.length, loop).map(i => doc.frames[i])) { // pingpong: there and back
    const slots = composite(doc, f, { drafts: false });
    const idx = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const s = slots[Math.floor(y / scale) * doc.width + Math.floor(x / scale)];
      idx[y * W + x] = s === EMPTY ? (trans >= 0 ? trans : 0) : s;
    }
    out.push(0x21, 0xf9, 0x04, (2 << 2) | (trans >= 0 ? 1 : 0)); u16(Math.round(f.duration / 10)); out.push(trans >= 0 ? trans : 0, 0);
    out.push(0x2c); u16(0); u16(0); u16(W); u16(H); out.push(0);
    out.push(minCode);
    const data = lzw(idx, minCode);
    for (let i = 0; i < data.length; i += 255) { const part = data.subarray(i, i + 255); out.push(part.length, ...part); }
    out.push(0);
  }
  out.push(0x3b);
  return Buffer.from(out);
}
function lzw(idx, minCode) {
  const clear = 1 << minCode, eoi = clear + 1, bytes = [];
  let size = minCode + 1, next = eoi + 1, dict = new Map(), acc = 0, nbits = 0;
  const emit = code => { acc |= code << nbits; nbits += size; while (nbits >= 8) { bytes.push(acc & 255); acc >>>= 8; nbits -= 8; } };
  emit(clear);
  let prefix = idx[0];
  for (let i = 1; i < idx.length; i++) {
    const k = idx[i], key = prefix * 256 + k;
    if (dict.has(key)) { prefix = dict.get(key); continue; }
    emit(prefix);
    if (next === 4096) { emit(clear); next = eoi + 1; size = minCode + 1; dict = new Map(); }
    else { if (next >= (1 << size)) size++; dict.set(key, next++); }
    prefix = k;
  }
  emit(prefix); emit(eoi);
  if (nbits > 0) bytes.push(acc & 255);
  return Uint8Array.from(bytes);
}
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }

// ---------- references ----------
function refName(raw) {
  const base = path.basename(String(raw || '')).replace(/[^\w.\- ]+/g, '_').slice(0, 80);
  if (!REF_TYPES[path.extname(base).toLowerCase()]) throw httpError(400, 'A reference must be a .png, .gif, .jpg or .webp file.');
  return base;
}
function listRefs() {
  const meta = refMeta();
  try {
    return fs.readdirSync(REFS).filter(f => REF_TYPES[path.extname(f).toLowerCase()]).sort()
      .map(f => { const st = fs.statSync(path.join(REFS, f)); return { name: f, url: `/refs/${encodeURIComponent(f)}?v=${Math.round(st.mtimeMs)}`, bytes: st.size, measureOnly: !!meta[f]?.measureOnly }; });
  } catch { return []; }
}
// Tags on references, kept beside the library (data/refs.json): {name: {measureOnly: true}}.
// A measure-only reference (licence group B/C: look and measure, never copy) can be viewed, compared
// and diffed, but import refuses its pixels, and the page disables Trace for it.
const REFS_META = path.join(DATA, 'refs.json');
function refMeta() { try { return JSON.parse(fs.readFileSync(REFS_META, 'utf8')); } catch { return {}; } }
function setRefMeta(name, patch) {
  const meta = refMeta();
  const next = { ...(meta[name] || {}), ...patch };
  for (const k of Object.keys(next)) if (next[k] === false || next[k] === null) delete next[k];
  if (Object.keys(next).length) meta[name] = next; else delete meta[name];
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = REFS_META + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(meta, null, 1)); fs.renameSync(tmp, REFS_META);
}
const sha256 = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex'); };
const pixelHash = img => sha256(`${img.width}x${img.height}:`, img.rgba);
// fingerprints of a library file: its bytes, and for a PNG its decoded pixels, so re-saving the
// same image with other compression does not slip past. Cached until the file changes.
const fingerprintCache = new Map();
function refFingerprints(name) {
  const file = path.join(REFS, name), st = fs.statSync(file), stamp = `${st.mtimeMs}:${st.size}`;
  const hit = fingerprintCache.get(name);
  if (hit && hit.stamp === stamp) return hit;
  const buf = fs.readFileSync(file);
  let pixels = null; try { pixels = pixelHash(check.decodePng(buf)); } catch {}
  const fp = { stamp, bytes: sha256(buf), pixels };
  fingerprintCache.set(name, fp);
  return fp;
}
function measureOnlyMatch(buf, img) {
  const meta = refMeta(), bytes = sha256(buf), pixels = img ? pixelHash(img) : null;
  for (const [name, m] of Object.entries(meta)) {
    if (!m.measureOnly) continue;
    let fp; try { fp = refFingerprints(name); } catch { continue; }
    if (fp.bytes === bytes || (pixels && fp.pixels === pixels)) return name;
  }
  return null;
}
// A library reference decoded and prepared for measuring: ?cell=WxH&index= picks one cell of a
// sheet; an enlarged image is brought to 1x and an opaque backdrop cleared (measure.prepareRef).
// On a sprite, a reference with a crop saved on that sprite is measured cropped unless the call names
// its own crop (crop=none measures the whole image).
// {name, x, y, w, h} crops an attached reference on this sprite; {name} alone (or a rect of the whole
// image) clears it. A PNG is checked against its size at 1x, as compare and diff will measure it.
function setRefCrop(doc, c) {
  if (!c || typeof c !== 'object' || typeof c.name !== 'string') throw httpError(400, 'crop is {"name", "x", "y", "w", "h"}, or {"name"} to clear it.');
  const name = refName(c.name);
  if (!doc.refs.includes(name)) throw httpError(404, `"${name}" is not attached to this sprite (POST refs {"add": name} first).`);
  if (c.x === undefined && c.y === undefined && c.w === undefined && c.h === undefined) { delete doc.refCrops[name]; return; }
  const rect = { x: c.x, y: c.y, w: c.w, h: c.h };
  if (!isCrop(rect)) throw httpError(400, 'A crop is whole pixels at 1x: x, y ≥ 0 and w, h ≥ 1.');
  if (/\.png$/i.test(name)) {
    let img; try { img = check.decodePng(fs.readFileSync(path.join(REFS, name))); } catch { img = null; }
    if (img) {
      const whole = measure.prepareRef(img, {}); // its size at 1x
      if (rect.x + rect.w > whole.width || rect.y + rect.h > whole.height) throw httpError(400, `The crop must lie inside ${name}, which is ${whole.width}×${whole.height} at 1×.`);
      if (rect.x === 0 && rect.y === 0 && rect.w === whole.width && rect.h === whole.height) { delete doc.refCrops[name]; return; }
    }
  }
  doc.refCrops[name] = rect;
}
function loadRef(name, url, doc) {
  let img;
  try { img = check.decodePng(fs.readFileSync(path.join(REFS, name))); }
  catch (e) { throw httpError(e.code === 'ENOENT' ? 404 : 400, e.code === 'ENOENT' ? `No reference called "${name}".` : `Could not read ${name}: ${e.message}`); }
  const q = url.searchParams.get('crop'), saved = doc && doc.refCrops[name];
  const crop = q === 'none' ? null : q !== null ? q : saved ? [saved.x, saved.y, saved.w, saved.h].join(',') : null;
  try { return measure.prepareRef(img, { crop, cell: url.searchParams.get('cell'), index: url.searchParams.get('index') ?? undefined }); }
  catch (e) { throw httpError(e.status || 400, e.message); }
}
const doublesArg = q => {
  const d = q.get('doubles') ?? 'all';
  if (d !== 'all' && d !== 'edge') throw httpError(400, 'doubles is "all" (default) or "edge" (only corners on the silhouette).');
  return d;
};
const darkArg = url => {
  if (!url.searchParams.has('dark')) return undefined;
  const d = Number(url.searchParams.get('dark'));
  if (!Number.isFinite(d) || d <= 0 || d > 1) throw httpError(400, 'dark is an OKLab lightness cutoff between 0 and 1 (0.33 is about #333333).');
  return d;
};

// ---------- http ----------
function send(res, status, body, type = 'application/json', extra = {}) {
  const data = type === 'application/json' ? JSON.stringify(body, null, 1) + '\n' : body;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...extra });
  res.end(data);
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > max) { reject(httpError(413, 'That upload is too large.')); req.destroy(); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const s = (await readBody(req, 5e6)).toString('utf8');
  try { return s ? JSON.parse(s) : {}; } catch { throw httpError(400, 'The request body is not valid JSON.'); }
}
const authorOf = (b, req, url) => String(b.author || req.headers['x-tandem-author'] || url.searchParams.get('author') || 'anonymous').slice(0, 40);
const DEFAULT_DOC = () => (docs.has('main') ? 'main' : docList()[0]?.id);
const download = (url, name) => (url.searchParams.has('download') ? { 'content-disposition': `attachment; filename="${name}"` } : {});

async function docRoute(req, res, url, doc, route) {
  if (req.method === 'GET') {
    if (route === 'canvas') return send(res, 200, state(doc));
    if (route === 'canvas.txt') return send(res, 200, text(doc, url), 'text/plain; charset=utf-8');
    if (route === 'canvas.png') return send(res, 200, png(doc, url), 'image/png', download(url, `${doc.id}.png`));
    if (route === 'sheet.png') return send(res, 200, sheetPng(doc, url), 'image/png', download(url, `${doc.id}-sheet.png`));
    if (route === 'sheet.json') return send(res, 200, sheetJson(doc, url), 'application/json', download(url, `${doc.id}-sheet.json`));
    if (route === 'godot.tres') return send(res, 200, godotTres(doc, url), 'text/plain; charset=utf-8', download(url, `${doc.id}.tres`));
    if (route === 'preview.png') return send(res, 200, previewPng(doc, url), 'image/png', download(url, `${doc.id}-preview.png`));
    if (route === 'anim.gif') return send(res, 200, gif(doc, url), 'image/gif', download(url, `${doc.id}.gif`));
    if (route === 'presence') return send(res, 200, [...doc.presence.values()]);
    if (route === 'palette') { // the palette audit: each colour in OKLCH, and whether each ramp's lightness steps are even
      const given = url.searchParams.get('ramps');
      const ramps = given ? given.split(/[;|]/).map(r => r.split(',').flatMap(part => { const m = /^(\d+)-(\d+)$/.exec(part.trim()); if (!m) return [Number(part)]; const [a, z] = [+m[1], +m[2]]; return Array.from({ length: Math.abs(z - a) + 1 }, (_, i) => (a <= z ? a + i : a - i)); })) : null;
      return send(res, 200, { locked: doc.locked, ...colour.audit(doc.palette, ramps) });
    }
    if (route === 'activity') return send(res, 200, doc.activity);
    if (route === 'refs') return send(res, 200, { refs: doc.refs, refCrops: doc.refCrops }); // without the pixels canvas carries
    if (route === 'notes') return send(res, 200, { notes: notesOf(doc) });
    if (route === 'lint' || route === 'anim-lint') {
      const q = url.searchParams, num = k => (q.has(k) ? Number(q.get(k)) : undefined), eo = { ...engineer.optionsFrom(q), dark: darkArg(url) };
      const lintOf = slots => engineer.merge(check.lint(slots, doc.width, doc.height, doc.palette, { flat: num('flat'), dark: darkArg(url), hole: num('hole'), doubles: doublesArg(q) }), engineer.lint(slots, doc.width, doc.height, doc.palette, eo), q.get('checks'));
      if (route === 'lint' && q.get('frames') !== 'all') { const { frame, slots, label } = viewSlots(doc, url); return send(res, 200, { frame: frameIndex(doc, frame), view: label, ...lintOf(slots) }); }
      return send(res, 200, engineer.animReport(doc, composite, eo, q.get('checks'), route === 'lint' ? lintOf : null));
    }
    if (route === 'compare') {
      const name = refName(url.searchParams.get('ref') || ''), ref = loadRef(name, url, doc), dark = darkArg(url);
      const { frame } = viewSlots(doc, url);
      const mine = check.stats(rgbaFrame(doc, frame, { drafts: url.searchParams.get('drafts') !== '0' }), doc.width, doc.height, { dark });
      const theirs = check.stats(ref.rgba, ref.width, ref.height, { dark });
      return send(res, 200, { sprite: mine, reference: { name, ...ref.info, measureOnly: !!refMeta()[name]?.measureOnly, ...theirs }, notes: [...ref.notes, ...check.compare(mine, theirs)] });
    }
    if (route === 'diff' || route === 'diff.png') { // pixel diff of a frame against a reference (or one cell of it)
      const name = refName(url.searchParams.get('ref') || ''), ref = loadRef(name, url, doc);
      const { frame } = viewSlots(doc, url);
      const mine = { width: doc.width, height: doc.height, rgba: rgbaFrame(doc, frame, { drafts: url.searchParams.get('drafts') !== '0' }) };
      if (route === 'diff.png') {
        const im = measure.diffImage(mine, ref, clampScale(url.searchParams.get('scale') || 8));
        return send(res, 200, encodePng(im.width, im.height, im.pixel), 'image/png', download(url, `${doc.id}-diff.png`));
      }
      return send(res, 200, { frame: frameIndex(doc, frame), ref: { name, ...ref.info, notes: ref.notes }, ...measure.diff(mine, ref) });
    }
    if (route === 'events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      sse(res, 'reset', state(doc));
      sse(res, 'presence', [...doc.presence.values()]);
      sse(res, 'docs', docList());
      sse(res, 'history', doc.activity);
      doc.clients.add(res); allClients.add(res);
      req.on('close', () => { doc.clients.delete(res); allClients.delete(res); });
      return;
    }
  }
  if (req.method === 'POST') {
    const b = await readJson(req);
    const author = authorOf(b, req, url);
    if (route === 'canvas') { // resize (keep: true) or clear every frame and layer
      const w = Number(b.width ?? doc.width), h = Number(b.height ?? doc.height);
      checkSize(w, h);
      for (const f of doc.frames) for (const k of Object.keys(f.cels)) {
        const old = f.cels[k], next = new Array(w * h).fill(EMPTY);
        if (b.keep) for (let y = 0; y < Math.min(h, doc.height); y++) for (let x = 0; x < Math.min(w, doc.width); x++) next[y * w + x] = old[y * doc.width + x];
        f.cels[k] = next;
      }
      Object.assign(doc, { width: w, height: h, history: [] });
      doc.redo.clear();
      structureChanged(doc, author, b.keep ? 'resize' : 'clear');
      return send(res, 200, { ok: true, width: w, height: h, version: doc.version });
    }
    if (route === 'palette') {
      if (b.swap && b.swap.copy) return send(res, 200, { ok: true, ...variantOf(doc, typeof b.swap.copy === 'string' ? b.swap.copy : undefined, swapMap(doc, b.swap), author, b.swap.project ?? b.project) });
      return send(res, 200, { ok: true, ...(await paletteOp(doc, { ...b, author })) });
    }
    if (route === 'variant') { // {name, map: {slot or "#hex": "#hex"}}: a recoloured copy (factions, biomes, equipment)
      if (!b.map || typeof b.map !== 'object' || !Object.keys(b.map).length) throw httpError(400, 'variant needs map: {slot or "#hex": "#newhex", ...}.');
      return send(res, 200, { ok: true, ...variantOf(doc, b.name, swapMap(doc, { map: b.map }), author, b.project) });
    }
    if (route === 'settings') { // {grid: 0 | 2..256}: the sprite's tile size, shown on the canvas and in canvas.txt
      if (b.grid !== undefined) {
        const g = Number(b.grid);
        if (!Number.isInteger(g) || (g !== 0 && (g < 2 || g > MAX_SIDE))) throw httpError(400, `The tile grid is 0 (off) or a whole number from 2 to ${MAX_SIDE}.`);
        doc.grid = g;
      }
      let warning = null;
      if (b.loop !== undefined) { // how the animation plays: loop, pingpong or once (holds the last frame); null = guess from the name
        if (b.loop !== null && !exporter.LOOPS.includes(b.loop)) throw httpError(400, 'loop is "loop", "pingpong" or "once" (null goes back to guessing from the name).');
        if ((doc.loop ?? null) !== b.loop) pushFrameEntry(doc, author, 'loop', [{ t: 'loop', before: doc.loop ?? null, after: b.loop }]);
        doc.loop = b.loop;
        warning = exporter.loopWarning(doc.name, exporter.loopOf(doc).loop);
      }
      structureChanged(doc, author, b.loop !== undefined && b.grid === undefined ? 'loop' : 'grid');
      return send(res, 200, { ok: true, grid: doc.grid, ...exporter.loopOf(doc), ...(warning ? { warning } : {}) });
    }
    if (route === 'refs') { // {add: name} attaches a library image to this sprite; {remove: name} detaches it; {crop: {name, x, y, w, h}} crops it
      if (b.crop !== undefined) setRefCrop(doc, b.crop);
      if (b.add) { const n = refName(b.add); if (!fs.existsSync(path.join(REFS, n))) throw httpError(404, `No reference called "${n}" in the library.`); if (!doc.refs.includes(n)) doc.refs.push(n); }
      if (b.remove) { doc.refs = doc.refs.filter(r => r !== b.remove); delete doc.refCrops[b.remove]; }
      structureChanged(doc, author, b.crop !== undefined && !b.add && !b.remove ? 'crop' : 'refs');
      return send(res, 200, { ok: true, refs: doc.refs, refCrops: doc.refCrops });
    }
    if (route === 'notes') return send(res, 200, { ok: true, ...noteOp(doc, b, author) });
    if (route === 'layers') return send(res, 200, { ok: true, ...layerOp(doc, b, author) });
    if (route === 'frames') return send(res, 200, { ok: true, ...frameOp(doc, b, author) });
    if (route === 'undo') return send(res, 200, { ok: true, ...undo(doc, author) });
    if (route === 'redo') return send(res, 200, { ok: true, ...redo(doc, author) });
    if (route === 'presence') {
      const x = Number(b.x), y = Number(b.y);
      const sel = selOf(b.sel);
      const extra = { sel, ...(Number.isInteger(b.frame) ? { frame: b.frame } : {}) };
      if (inBounds(doc, x, y)) touch(doc, author, y * doc.width + x, b.kind || 'cursor', extra);
      else { doc.presence.delete(author); broadcast(doc, 'presence', [...doc.presence.values()]); }
      return send(res, 200, { ok: true });
    }
    if (route === 'batch') { // {ops: [{op: "rows", ...body}, ...]}: e.g. every layer of a frame in one request
      if (!Array.isArray(b.ops) || !b.ops.length) throw httpError(400, 'batch needs ops: a list of {op, ...} paint calls.');
      const results = [];
      for (const [n, o] of b.ops.entries()) {
        const fn = ops[o.op];
        if (!fn) throw httpError(400, `batch op ${n}: "${o.op}" is not a paint op (pixels, rows, rect, line, ellipse, fill, gradient). Ops before it were applied.`);
        const t = resolveTarget(doc, o, author);
        results.push(commit(doc, author, t, paintOp(doc, o, t, maskedFn(fn)), o.op));
      }
      return send(res, 200, { ok: true, results });
    }
    if (ops[route]) {
      const target = resolveTarget(doc, b, author);
      const label = route === 'pixels' && ['stroke', 'shade', 'move'].includes(b.label) ? b.label : route;
      return send(res, 200, { ok: true, ...commit(doc, author, target, paintOp(doc, b, target, maskedFn(ops[route])), label) });
    }
  }
  throw httpError(404, `No route ${req.method} ${url.pathname}. See GET /AGENTS.md.`);
}

const SHORT = new Set(['notes', 'batch', 'godot.tres', 'preview.png', 'variant', 'gradient', 'lint', 'anim-lint', 'compare', 'diff', 'diff.png', 'settings', 'ellipse', 'activity', 'refs', 'canvas', 'canvas.txt', 'canvas.png', 'sheet.png', 'sheet.json', 'anim.gif', 'presence', 'events', 'pixels', 'rect', 'line', 'fill', 'rows',
  'undo', 'redo', 'palette', 'layers', 'frames']);

// Tile maps (lib/maps.js): /api/maps, /api/m/<id>/..., /api/tilesets/<sprite>. Tilesets are sprites.
const maps = require('./lib/maps').create({
  DATA, httpError, encodePng, send, readJson, readBody, authorOf, newId, sse, broadcastAll, allClients, rgbaFrame,
  getSprite: id => docs.get(id),
  resolveProject: ref => projects.resolve(ref),
  hasProject: id => projects.has(id),
  projectsChanged: () => broadcastAll('projects', projectList()),
  createSprite(src, author) { // a tileset made for an imported map (in the map's project)
    const doc = makeDoc({ ...src, id: slug(src.name) });
    record(doc, author, `made this as the tileset of an imported map`);
    save(doc); broadcastAll('docs', docList());
    return doc;
  },
});
framesMoved = (doc, author) => maps.framesChanged(doc, author);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (!allowed(req, url)) {
      if (req.method === 'GET' && (p === '/' || p === '/index.html'))
        return send(res, 401, '<!doctype html><meta charset="utf-8"><title>Tandem</title><body style="font:16px system-ui;padding:40px;max-width:36em">Tandem needs its access link. Ask the person running it for the address with <code>?token=</code> on the end.</body>', 'text/html; charset=utf-8');
      throw httpError(401, 'Tandem needs its access token: send the x-tandem-token header, or open the access link once.');
    }
    // a ?token= visit turns into a cookie, so the page, its live stream and downloads keep working
    const tokenCookie = TOKEN && url.searchParams.get('token') === TOKEN ? { 'set-cookie': `tandem_token=${encodeURIComponent(TOKEN)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` } : {};
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'index.html')), 'text/html; charset=utf-8', tokenCookie);
    if (req.method === 'GET' && p === '/maps.js') return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'maps.js')), 'text/javascript; charset=utf-8');
    if (maps.handles(p)) return await maps.route(req, res, url);
    if (req.method === 'GET' && p === '/AGENTS.md') return send(res, 200, fs.readFileSync(path.join(__dirname, 'AGENTS.md')), 'text/markdown; charset=utf-8');

    // project
    if (p === '/api/docs' && req.method === 'GET') return send(res, 200, docList(projectFilter(url)));
    if (p === '/api/docs' && req.method === 'POST') {
      const b = await readJson(req);
      const [dw, dh] = sizeArg();
      const w = Number(b.width ?? dw), h = Number(b.height ?? b.width ?? dh);
      checkSize(w, h);
      const name = String(b.name || 'Untitled').trim().slice(0, 60) || 'Untitled';
      const palette = b.palette ? [...new Set(b.palette.map(color).filter(Boolean))].slice(0, MAX_COLOURS) : null;
      const project = projects.resolve(b.project);
      const doc = makeDoc({ id: slug(b.id || name), name, width: w, height: h, palette, project });
      save(doc); broadcastAll('docs', docList()); if (project) broadcastAll('projects', projectList());
      return send(res, 200, { ok: true, id: doc.id, name: doc.name, width: w, height: h, project });
    }
    if (p === '/api/docs/rename' && req.method === 'POST') {
      const b = await readJson(req), doc = getDoc(b.id);
      doc.name = String(b.name || '').trim().slice(0, 60) || doc.name;
      save(doc); broadcastAll('docs', docList());
      return send(res, 200, { ok: true, id: doc.id, name: doc.name });
    }
    if (p === '/api/docs/delete' && req.method === 'POST') {
      const b = await readJson(req), doc = getDoc(b.id);
      if (docs.size === 1) throw httpError(400, 'This is the only sprite. Make another before deleting it.');
      writeNow(doc); // flush any pending edit, so the trash copy is complete
      // Deleted sprites move to data/trash, so a mistake can be undone by moving the file back.
      fs.mkdirSync(path.join(DATA, 'trash'), { recursive: true });
      const file = path.join(DOCS, doc.id + '.json');
      const stamp = Date.now();
      if (fs.existsSync(file)) fs.renameSync(file, path.join(DATA, 'trash', `${doc.id}-${stamp}.json`));
      const hfile = path.join(DOCS, doc.id + '.history.json');
      if (fs.existsSync(hfile)) fs.renameSync(hfile, path.join(DATA, 'trash', `${doc.id}-${stamp}.history.json`));
      docs.delete(doc.id);
      for (const c of doc.clients) sse(c, 'deleted', { id: doc.id, author: authorOf(b, req, url) });
      broadcastAll('docs', docList()); broadcastAll('projects', projectList());
      return send(res, 200, { ok: true });
    }

    // projects: a list in data/projects.json; each sprite and map names its own (absent = Unsorted)
    if (p === '/api/projects' && req.method === 'GET') return send(res, 200, projectList());
    if (p === '/api/projects' && req.method === 'POST') {
      const b = await readJson(req), pr = projects.add(b.name, b.id);
      projectsChanged();
      return send(res, 200, { ok: true, ...pr });
    }
    if (p === '/api/projects/rename' && req.method === 'POST') {
      const b = await readJson(req), pr = projects.rename(projects.resolve(b.id) ?? b.id, b.name);
      projectsChanged();
      return send(res, 200, { ok: true, ...pr });
    }
    if (p === '/api/projects/reorder' && req.method === 'POST') {
      const b = await readJson(req);
      projects.reorder(b.ids ? b : { ...b, id: projects.resolve(b.id) ?? b.id });
      projectsChanged();
      return send(res, 200, { ok: true, ...projectList() });
    }
    if (p === '/api/projects/delete' && req.method === 'POST') {
      // never deletes a sprite or map: each one in the project becomes Unsorted
      const b = await readJson(req), id = projects.resolve(b.id);
      if (!id) throw httpError(400, 'delete needs the id of a project.');
      let sprites = 0;
      for (const d of docs.values()) if (d.project === id) { d.project = null; save(d); sprites++; }
      const mapsMoved = maps.clearProject(id);
      const gone = projects.remove(id);
      projectsChanged({ sprites: true, maps: true });
      return send(res, 200, { ok: true, id: gone.id, name: gone.name, unsorted: { sprites, maps: mapsMoved } });
    }
    if (p === '/api/projects/move' && req.method === 'POST') {
      // {project: id | name | null, sprites: [ids], maps: [ids]}: every id is checked before anything moves
      const b = await readJson(req), project = projects.resolve(b.project);
      const list = v => (v === undefined ? [] : Array.isArray(v) ? v : [v]).map(String);
      const ids = [...list(b.sprites), ...list(b.ids), ...list(b.id)], mapIds = list(b.maps);
      if (!ids.length && !mapIds.length) throw httpError(400, 'move needs sprites: [ids] and/or maps: [ids], and project (null for Unsorted).');
      const sprites = [...new Set(ids)].map(getDoc);
      maps.checkIds(mapIds);
      for (const d of sprites) if (d.project !== project) { d.project = project; save(d); }
      const movedMaps = maps.setProject(mapIds, project);
      projectsChanged({ sprites: sprites.length > 0, maps: movedMaps > 0 || mapIds.length > 0 });
      return send(res, 200, { ok: true, project, sprites: sprites.length, maps: movedMaps });
    }

    // import: PNG files become a sprite. POST /api/import?name=&fw=&fh= with the PNG as the body makes a
    // sprite (a sheet is split into fw x fh frames); POST /api/d/<id>/import-frame appends one PNG as a frame.
    if (req.method === 'POST' && (p === '/api/import' || /^\/api\/d\/[a-z0-9-]+\/import-frame$/.test(p))) {
      const buf = await readBody(req, 20e6);
      let img;
      try { img = check.decodePng(buf); } catch (e) { throw httpError(400, `That file could not be read as a PNG (${e.message}). Export it as an 8-bit PNG and try again.`); }
      const barred = measureOnlyMatch(buf, img);
      if (barred) throw httpError(403, `"${barred}" is a measure-only reference: its licence lets you look at it and measure against it, not copy its pixels into a sprite. Compare or diff against it instead, and paint your own.`);
      const author = url.searchParams.get('author') || 'anonymous';
      let doc, fw, fh;
      if (p === '/api/import') {
        fw = Number(url.searchParams.get('fw')) || img.width; fh = Number(url.searchParams.get('fh')) || img.height;
        if (img.width % fw || img.height % fh) throw httpError(400, `The image is ${img.width}×${img.height}, which does not divide into ${fw}×${fh} frames.`);
        checkSize(fw, fh);
        const name = String(url.searchParams.get('name') || 'Imported').trim().slice(0, 60) || 'Imported';
        const project = projects.resolve(url.searchParams.get('project'));
        doc = makeDoc({ id: slug(name), name, width: fw, height: fh, palette: [], project });
        doc.frames = [];
      } else {
        doc = getDoc(p.split('/')[3]); fw = doc.width; fh = doc.height;
        if (img.width !== fw || img.height !== fh) throw httpError(400, `This frame is ${img.width}×${img.height}; the sprite is ${fw}×${fh}.`);
      }
      // colours: exact, up to 256 across the whole sprite; partial transparency rounds to on or off
      const cols = img.width / fw, rows = img.height / fh, lid = doc.layers[0].id, added = [];
      if (doc.frames.length + cols * rows > MAX_FRAMES) throw httpError(400, `That would pass ${MAX_FRAMES} frames.`);
      let soft = 0;
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const cel = new Array(fw * fh).fill(EMPTY);
        for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
          const o = ((r * fh + y) * img.width + c * fw + x) * 4, a = img.rgba[o + 3];
          if (a > 0 && a < 255) soft++;
          if (a < 128) continue;
          const hex = '#' + [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]].map(v => v.toString(16).padStart(2, '0')).join('');
          let i = doc.palette.indexOf(hex);
          if (i < 0) {
            if (doc.palette.length >= MAX_COLOURS) { if (p === '/api/import') docs.delete(doc.id); throw httpError(400, `The image has more than ${MAX_COLOURS} colours. Reduce its colours (index it) and import again.`); }
            doc.palette.push(hex); i = doc.palette.length - 1;
          }
          cel[y * fw + x] = i;
        }
        if (cel.every(v => v === EMPTY) && cols * rows > 1) continue;   // empty cells at the end of a sheet are skipped
        const f = { id: newId('f'), duration: 100, cels: { [lid]: cel } };
        doc.frames.push(f); added.push(doc.frames.length - 1);
      }
      if (!doc.frames.length) doc.frames.push({ id: newId('f'), duration: 100, cels: {} });
      if (!doc.palette.length) doc.palette = DEFAULT_PALETTE.slice();
      record(doc, author, p === '/api/import' ? `imported ${doc.frames.length} frame${doc.frames.length === 1 ? '' : 's'} from a PNG` : 'imported a frame');
      structureChanged(doc, author, 'frames');
      if (p === '/api/import' && doc.project) broadcastAll('projects', projectList());
      return send(res, 200, { ok: true, id: doc.id, name: doc.name, project: projectOf(doc), width: fw, height: fh, frames: doc.frames.length, added: added.length, colours: doc.palette.length, softPixels: soft });
    }

    if (req.method === 'GET' && p === '/api/godot-readme') return send(res, 200, exporter.GODOT_README, 'text/plain; charset=utf-8');

    // Lospec palettes (fetched once, then cached in data/lospec/)
    if (req.method === 'GET' && p === '/api/lospec') {
      const all = await Promise.all(LOSPEC_PICKS.map(sl => lospec(sl).catch(() => null)));
      return send(res, 200, all.filter(Boolean));
    }
    const lm = /^\/api\/lospec\/([a-z0-9-]+)$/.exec(p);
    if (req.method === 'GET' && lm) return send(res, 200, await lospec(lm[1]));

    // references
    if (req.method === 'GET' && p === '/api/refs') return send(res, 200, listRefs());
    const rp = /^\/api\/refs\/(.+)\/palette$/.exec(p);
    if (req.method === 'GET' && rp) { // the distinct colours of a reference (or one cell), commonest first
      const name = refName(decodeURIComponent(rp[1])), ref = loadRef(name, url);
      return send(res, 200, { name, ...ref.info, width: ref.width, height: ref.height, notes: ref.notes, ...measure.paletteOf(ref) });
    }
    if (req.method === 'POST' && p === '/api/refs' && !url.searchParams.has('name')) { // {tag: {name, measureOnly}}
      const b = await readJson(req);
      if (!b.tag || typeof b.tag !== 'object') throw httpError(400, 'Upload a reference with ?name=<file> and the image as the body, or tag one with {"tag": {"name", "measureOnly": true}}.');
      const name = refName(b.tag.name);
      if (!fs.existsSync(path.join(REFS, name))) throw httpError(404, `No reference called "${name}" in the library.`);
      if (b.tag.measureOnly !== undefined) setRefMeta(name, { measureOnly: !!b.tag.measureOnly });
      broadcastAll('refs', { author: authorOf(b, req, url), tagged: name });
      return send(res, 200, { ok: true, name, measureOnly: !!refMeta()[name]?.measureOnly });
    }
    if (req.method === 'GET' && p.startsWith('/refs/')) {
      const name = refName(decodeURIComponent(p.slice(6)));
      return send(res, 200, fs.readFileSync(path.join(REFS, name)), REF_TYPES[path.extname(name).toLowerCase()]);
    }
    if (req.method === 'POST' && p === '/api/refs') {
      const name = refName(url.searchParams.get('name'));
      const buf = await readBody(req, 10e6);
      fs.mkdirSync(REFS, { recursive: true });
      fs.writeFileSync(path.join(REFS, name), buf);
      if (url.searchParams.has('measureOnly')) setRefMeta(name, { measureOnly: !['0', 'false'].includes(url.searchParams.get('measureOnly')) });
      const into = url.searchParams.get('doc') && docs.get(url.searchParams.get('doc'));
      if (into && !into.refs.includes(name)) { into.refs.push(name); structureChanged(into, url.searchParams.get('author') || 'anonymous', 'refs'); }
      broadcastAll('refs', { author: url.searchParams.get('author') || 'anonymous', added: name });
      return send(res, 200, { ok: true, name, measureOnly: !!refMeta()[name]?.measureOnly });
    }
    if (req.method === 'POST' && p === '/api/refs/delete') {
      const b = await readJson(req);
      fs.rmSync(path.join(REFS, refName(b.name)), { force: true });
      setRefMeta(refName(b.name), { measureOnly: null });
      for (const d of docs.values()) if (d.refs.includes(b.name)) { d.refs = d.refs.filter(r => r !== b.name); delete d.refCrops[b.name]; structureChanged(d, authorOf(b, req, url), 'refs'); }
      broadcastAll('refs', { author: authorOf(b, req, url), removed: b.name });
      return send(res, 200, { ok: true });
    }

    // sprites: /api/d/<id>/<route>, or the short /api/<route> for the default sprite (or ?doc=<id>)
    const m = /^\/api\/d\/([a-z0-9-]+)\/([\w.-]+)$/.exec(p);
    if (m) return await docRoute(req, res, url, getDoc(m[1]), m[2]);
    const short = p.startsWith('/api/') && p.slice(5);
    if (short && SHORT.has(short)) return await docRoute(req, res, url, getDoc(url.searchParams.get('doc') || DEFAULT_DOC()), short);

    throw httpError(404, `No route ${req.method} ${p}. See GET /AGENTS.md.`);
  } catch (e) {
    if (res.headersSent) return res.end();
    const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
    send(res, status, { error: e.code === 'ENOENT' ? 'Not found.' : e.message });
  }
});

// On stop or restart, write every sprite first, so no edit waiting for its save is lost.
function shutdown(sig) {
  for (const d of docs.values()) { if (d.saveTimer) { try { writeNow(d); } catch (e) { console.error(`could not save ${d.id}: ${e.message}`); } } }
  maps.flushAll();
  console.log(`saved, stopping (${sig})`);
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

projects.load();
loadAll();
maps.loadAll();
server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log(`Tandem on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${addr.port}  (${docs.size} sprites, data ${DATA})`);
  if (!LOCAL_ONLY) console.log(`Shared beyond this machine. Access link for others: http://<this-machine>:${addr.port}/?token=${TOKEN}`);
});
module.exports = { server };

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const [k, v] = a[i].slice(2).split('='); o[k] = v ?? a[++i]; }
  if (o.size) { const [w, h] = String(o.size).split('x'); o.width = w; o.height = h || w; }
  return o;
}
