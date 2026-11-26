#!/usr/bin/env node
// Tandem: a pixel editor that people and agents edit at the same time.
// Zero dependencies. Browsers get live updates over Server-Sent Events; everyone
// (browser, agent, CLI) writes through the same small HTTP API.
//
// A project is a folder of documents ("sprites"). Each document has its own size,
// palette and pixels. Pixels store a palette slot, not a colour, so changing a slot
// recolours every pixel that uses it.

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port ?? process.env.TANDEM_PORT ?? 7480);
// Localhost only by default: there is no auth. Pass --host 0.0.0.0 to share on the LAN.
const HOST = args.host || process.env.TANDEM_HOST || '127.0.0.1';
const DATA = path.resolve(args.data || process.env.TANDEM_DATA || path.join(__dirname, 'data'));
const DOCS = path.join(DATA, 'docs');
const REFS = path.join(DATA, 'refs');
const REF_TYPES = { '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const MAX_SIDE = 256;
const MAX_COLOURS = 256;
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
function makeDoc({ id, name, width, height, palette, locked, pixels, version, updatedAt }) {
  checkSize(width, height);
  const doc = {
    id, name: String(name || id).slice(0, 60), width, height,
    palette: (palette || DEFAULT_PALETTE).slice(0, MAX_COLOURS), locked: !!locked,
    pixels: pixels && pixels.length === width * height ? pixels : new Array(width * height).fill(EMPTY),
    version: version || 0, updatedAt: updatedAt || Date.now(),
    history: [], clients: new Set(), presence: new Map(), saveTimer: null,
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
  const file = path.join(DOCS, doc.id + '.json'), tmp = file + '.tmp';
  const { id, name, width, height, palette, locked, pixels, version, updatedAt } = doc;
  fs.writeFileSync(tmp, JSON.stringify({ id, name, width, height, palette, locked, pixels, version, updatedAt }));
  fs.renameSync(tmp, file);
}
function loadAll() {
  fs.mkdirSync(DOCS, { recursive: true });
  for (const f of fs.readdirSync(DOCS)) {
    if (!f.endsWith('.json')) continue;
    try { makeDoc(JSON.parse(fs.readFileSync(path.join(DOCS, f), 'utf8'))); }
    catch (e) { console.error(`skipped ${f}: ${e.message}`); }
  }
  // One-time move of the single-canvas file (data/canvas.json, colours stored as hex) into a document.
  const legacy = path.join(DATA, 'canvas.json');
  if (!docs.size && fs.existsSync(legacy)) {
    const old = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    const palette = [...new Set(old.pixels.filter(Boolean))].slice(0, MAX_COLOURS);
    const doc = makeDoc({ id: 'main', name: 'Main', width: old.width, height: old.height, palette: palette.length ? palette : null, version: old.version });
    doc.pixels = old.pixels.map(c => (c ? doc.palette.indexOf(c) : EMPTY));
    save(doc);
    fs.renameSync(legacy, legacy + '.migrated');
    console.log(`moved ${legacy} into document "main"`);
  }
  if (!docs.size) {
    const [w, h] = sizeArg();
    save(makeDoc({ id: 'main', name: 'Main', width: w, height: h }));
  }
}
function sizeArg() { return [Number(args.width || 32), Number(args.height || args.width || 32)]; }
function docList() {
  return [...docs.values()].sort((a, b) => a.name.localeCompare(b.name))
    .map(d => ({ id: d.id, name: d.name, width: d.width, height: d.height, colours: d.palette.length, version: d.version, updatedAt: d.updatedAt }));
}
function getDoc(id) {
  const doc = docs.get(id);
  if (!doc) throw httpError(404, `No sprite called "${id}". GET /api/docs lists them.`);
  return doc;
}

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
  if (doc.locked || doc.palette.length >= MAX_COLOURS || !doc.palette.length) {
    if (!doc.palette.length) { doc.palette.push(hex); paletteChanged(doc); return 0; }
    return nearest(doc.palette, hex);
  }
  doc.palette.push(hex);
  paletteChanged(doc);
  return doc.palette.length - 1;
}
function paletteChanged(doc) { broadcast(doc, 'palette', { palette: doc.palette, locked: doc.locked }); save(doc); }
const hexAt = (doc, i) => (doc.pixels[i] === EMPTY ? null : doc.palette[doc.pixels[i]] ?? null);

// ---------- edits ----------
function inBounds(doc, x, y) { return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < doc.width && y < doc.height; }
function put(doc, writes, x, y, s) { if (inBounds(doc, x, y)) writes.set(y * doc.width + x, s); }
function commit(doc, author, writes, label) {
  const changes = [];
  for (const [i, after] of writes) {
    const before = doc.pixels[i];
    if (before !== after) { doc.pixels[i] = after; changes.push([i, before, after]); }
  }
  if (!changes.length) return { changed: 0, version: doc.version };
  doc.version++;
  doc.updatedAt = Date.now();
  doc.history.push({ author, label, changes });
  if (doc.history.length > HISTORY) doc.history.shift();
  broadcast(doc, 'op', { author, label, version: doc.version, pixels: changes.map(([i, , a]) => [i % doc.width, Math.floor(i / doc.width), a]) });
  touch(doc, author, changes[changes.length - 1][0], 'edit');
  save(doc);
  return { changed: changes.length, version: doc.version };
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
  fill(doc, b) {
    const { x, y } = b, s = slotOf(doc, b.color ?? b.colour), w = new Map();
    if (!inBounds(doc, x, y)) throw httpError(400, 'The fill point is outside the canvas.');
    const W = doc.width, target = doc.pixels[y * W + x];
    if (target === s) return w;
    const seen = new Uint8Array(doc.pixels.length), stack = [y * W + x];
    while (stack.length) {
      const i = stack.pop();
      if (seen[i] || doc.pixels[i] !== target) continue;
      seen[i] = 1; w.set(i, s);
      const px = i % W;
      if (px > 0) stack.push(i - 1);
      if (px < W - 1) stack.push(i + 1);
      if (i >= W) stack.push(i - W);
      if (i + W < doc.pixels.length) stack.push(i + W);
    }
    return w;
  },
  // Paint text rows at (x, y). With a legend, each character maps through it (to a colour, null,
  // or a palette slot number). Without one, the characters are the document's own palette glyphs,
  // exactly as GET canvas.txt prints them, so an agent can read, edit and send rows straight back.
  rows(doc, b) {
    const { x = 0, y = 0, rows, legend } = b, w = new Map();
    if (!Array.isArray(rows)) throw httpError(400, 'rows must be a list of strings.');
    let map;
    if (legend && Object.keys(legend).length) map = new Map(Object.entries(legend).map(([k, v]) => [k, slotOf(doc, v)]));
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

function undo(doc, author) {
  for (let k = doc.history.length - 1; k >= 0; k--) {
    if (doc.history[k].author !== author) continue;
    const [entry] = doc.history.splice(k, 1);
    const w = new Map();
    // Only restore pixels nobody has painted over since.
    for (const [i, before, after] of entry.changes) if (doc.pixels[i] === after) w.set(i, before);
    const res = commit(doc, author, w, 'undo');
    if (res.changed) doc.history.pop(); // an undo is not itself undoable
    return { ...res, undid: entry.label };
  }
  return { changed: 0, version: doc.version, undid: null };
}

// ---------- Lospec ----------
// A starter list for the picker; any other Lospec name still loads by typing it.
const LOSPEC_PICKS = ['pico-8', 'sweetie-16', 'dawnbringer-16', 'na16', 'dawnbringer-32', 'endesga-32', 'apollo', 'fantasy-24',
  'resurrect-64', 'endesga-64', 'aap-64', 'slso8', 'nyx8', 'ammo-8', 'rust-gold-8', 'oil-6', 'twilight-5', '1bit-monitor-glow'];
const lospecCache = new Map();
async function lospec(slug) {
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) throw httpError(400, 'A Lospec palette name looks like "endesga-32".');
  if (lospecCache.has(slug)) return lospecCache.get(slug);
  const file = path.join(DATA, 'lospec', slug + '.json');
  let pal = null;
  try { pal = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!pal) {
    const r = await fetch(`https://lospec.com/palette-list/${slug}.json`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (!r || !r.ok) throw httpError(404, `Lospec has no palette called "${slug}". Copy the name from its lospec.com/palette-list address.`);
    const j = await r.json();
    pal = { slug, name: j.name || slug, author: j.author || null, colors: (j.colors || []).map(color).filter(Boolean) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(pal));
  }
  lospecCache.set(slug, pal);
  return pal;
}

// ---------- palette ----------
async function paletteOp(doc, b) {
  if (b.locked !== undefined) doc.locked = !!b.locked;
  if (b.set) { // {index, color}: recolours every pixel in that slot
    const { index } = b.set, hex = color(b.set.color ?? b.set.colour);
    if (!Number.isInteger(index) || index < 0 || index >= doc.palette.length) throw httpError(400, `Palette slot ${index} does not exist.`);
    if (hex === null) throw httpError(400, 'A palette slot needs a colour. To clear its pixels, remove the slot.');
    doc.palette[index] = hex;
  }
  if (b.add !== undefined) {
    if (doc.palette.length >= MAX_COLOURS) throw httpError(400, `The palette is full (${MAX_COLOURS} colours).`);
    const hex = color(b.add);
    if (hex && !doc.palette.includes(hex)) doc.palette.push(hex);
  }
  if (b.remove !== undefined) { // {remove: index, into?: index}: its pixels move to `into`, or are cleared
    const r = b.remove, into = b.into ?? EMPTY;
    if (!Number.isInteger(r) || r < 0 || r >= doc.palette.length) throw httpError(400, `Palette slot ${r} does not exist.`);
    if (into === r) throw httpError(400, 'A slot cannot be merged into itself.');
    doc.palette.splice(r, 1);
    const target = into === EMPTY ? EMPTY : into > r ? into - 1 : into;
    doc.pixels = doc.pixels.map(s => (s === r ? target : s > r ? s - 1 : s));
    doc.history = []; // slot numbers moved, so old undo steps no longer line up
    resetAll(doc);
  }
  if (b.lospec || b.colors) { // replace or extend the palette; with replace, pixels snap to the nearest new colour
    let incoming;
    if (b.lospec) incoming = (await lospec(b.lospec)).colors;
    else incoming = b.colors;
    const hexes = [...new Set(incoming.map(color).filter(Boolean))].slice(0, MAX_COLOURS);
    if (!hexes.length) throw httpError(400, 'That palette has no colours.');
    if (b.mode === 'append') {
      for (const h of hexes) if (!doc.palette.includes(h) && doc.palette.length < MAX_COLOURS) doc.palette.push(h);
    } else {
      const old = doc.palette;
      const remap = old.map(h => nearest(hexes, h));
      doc.palette = hexes;
      doc.pixels = doc.pixels.map(s => (s === EMPTY ? EMPTY : remap[s]));
      doc.history = [];
      resetAll(doc);
    }
  }
  doc.version++;
  paletteChanged(doc);
  return { palette: doc.palette, locked: doc.locked, version: doc.version };
}

// ---------- presence + events ----------
function touch(doc, author, i, kind) {
  doc.presence.set(author, { author, x: i % doc.width, y: Math.floor(i / doc.width), kind, at: Date.now() });
  broadcast(doc, 'presence', [...doc.presence.values()]);
}
function sse(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function broadcast(doc, event, data) { for (const res of doc.clients) sse(res, event, data); }
function broadcastAll(event, data) { for (const res of allClients) sse(res, event, data); }
function resetAll(doc, author) { broadcast(doc, 'reset', { ...state(doc), author }); }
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
function rowsOf(doc) {
  const out = [];
  for (let y = 0; y < doc.height; y++) {
    const row = [];
    for (let x = 0; x < doc.width; x++) row.push(hexAt(doc, y * doc.width + x));
    out.push(row);
  }
  return out;
}
function state(doc) {
  return { id: doc.id, name: doc.name, width: doc.width, height: doc.height, version: doc.version, updatedAt: doc.updatedAt,
    palette: doc.palette, locked: doc.locked, pixels: doc.pixels, rows: rowsOf(doc) };
}
function text(doc, rulers) {
  const used = new Set(doc.pixels.filter(s => s !== EMPTY));
  const head = [`# ${doc.name} (${doc.id}) ${doc.width}x${doc.height} v${doc.version}, ${doc.palette.length} colours${doc.locked ? ', locked' : ''}`,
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
    for (let x = 0; x < doc.width; x++) { const s = doc.pixels[y * doc.width + x]; line += s === EMPTY ? '.' : GLYPHS[s] || '?'; }
    body.push(rulers ? String(y).padStart(pad) + ' ' + line : line);
  }
  return head.join('\n') + '\n\n' + body.join('\n') + '\n';
}
function png(doc, scale = 1, grid = false) {
  scale = Math.max(1, Math.min(64, Math.floor(scale) || 1));
  const W = doc.width * scale, H = doc.height * scale;
  const raw = Buffer.alloc((W * 4 + 1) * H);
  const cols = doc.palette.map(h => [...rgb(h), h.length === 9 ? parseInt(h.slice(7, 9), 16) : 255]);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const s = doc.pixels[Math.floor(y / scale) * doc.width + Math.floor(x / scale)];
      const o = y * (W * 4 + 1) + 1 + x * 4;
      if (grid && scale >= 4 && (x % scale === 0 || y % scale === 0)) { raw[o] = 128; raw[o + 1] = 128; raw[o + 2] = 128; raw[o + 3] = 90; }
      if (s !== EMPTY && cols[s]) { const c = cols[s]; raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2]; raw[o + 3] = c[3]; }
    }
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
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }

// ---------- references ----------
function refName(raw) {
  const base = path.basename(String(raw || '')).replace(/[^\w.\- ]+/g, '_').slice(0, 80);
  if (!REF_TYPES[path.extname(base).toLowerCase()]) throw httpError(400, 'A reference must be a .png, .gif, .jpg or .webp file.');
  return base;
}
function listRefs() {
  try {
    return fs.readdirSync(REFS).filter(f => REF_TYPES[path.extname(f).toLowerCase()]).sort()
      .map(f => { const st = fs.statSync(path.join(REFS, f)); return { name: f, url: `/refs/${encodeURIComponent(f)}?v=${Math.round(st.mtimeMs)}`, bytes: st.size }; });
  } catch { return []; }
}

// ---------- http ----------
function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body, null, 1) + '\n' : body;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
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

async function docRoute(req, res, url, doc, route) {
  if (req.method === 'GET') {
    if (route === 'canvas') return send(res, 200, state(doc));
    if (route === 'canvas.txt') return send(res, 200, text(doc, url.searchParams.get('rulers') !== '0'), 'text/plain; charset=utf-8');
    if (route === 'canvas.png') return send(res, 200, png(doc, Number(url.searchParams.get('scale') || 1), url.searchParams.has('grid')), 'image/png');
    if (route === 'presence') return send(res, 200, [...doc.presence.values()]);
    if (route === 'events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      sse(res, 'reset', state(doc));
      sse(res, 'presence', [...doc.presence.values()]);
      sse(res, 'docs', docList());
      doc.clients.add(res); allClients.add(res);
      req.on('close', () => { doc.clients.delete(res); allClients.delete(res); });
      return;
    }
  }
  if (req.method === 'POST') {
    const b = await readJson(req);
    const author = authorOf(b, req, url);
    if (route === 'canvas') { // resize (keep: true) or clear
      const w = Number(b.width ?? doc.width), h = Number(b.height ?? doc.height);
      checkSize(w, h);
      const fill = b.fill === undefined ? EMPTY : slotOf(doc, b.fill);
      const next = new Array(w * h).fill(fill);
      if (b.keep) for (let y = 0; y < Math.min(h, doc.height); y++) for (let x = 0; x < Math.min(w, doc.width); x++) next[y * w + x] = doc.pixels[y * doc.width + x];
      Object.assign(doc, { width: w, height: h, pixels: next, history: [], updatedAt: Date.now() });
      doc.version++;
      save(doc); resetAll(doc, author); broadcastAll('docs', docList());
      return send(res, 200, { ok: true, width: w, height: h, version: doc.version });
    }
    if (route === 'palette') return send(res, 200, { ok: true, ...(await paletteOp(doc, b)) });
    if (route === 'undo') return send(res, 200, { ok: true, ...undo(doc, author) });
    if (route === 'presence') {
      const x = Number(b.x), y = Number(b.y);
      if (inBounds(doc, x, y)) touch(doc, author, y * doc.width + x, b.kind || 'cursor');
      else { doc.presence.delete(author); broadcast(doc, 'presence', [...doc.presence.values()]); }
      return send(res, 200, { ok: true });
    }
    if (ops[route]) return send(res, 200, { ok: true, ...commit(doc, author, ops[route](doc, b), route) });
  }
  throw httpError(404, `No route ${req.method} ${url.pathname}. See GET /AGENTS.md.`);
}

const LEGACY = new Set(['canvas', 'canvas.txt', 'canvas.png', 'presence', 'events', 'pixels', 'rect', 'line', 'fill', 'rows', 'undo', 'palette']);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'index.html')), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/AGENTS.md') return send(res, 200, fs.readFileSync(path.join(__dirname, 'AGENTS.md')), 'text/markdown; charset=utf-8');

    // project
    if (p === '/api/docs' && req.method === 'GET') return send(res, 200, docList());
    if (p === '/api/docs' && req.method === 'POST') {
      const b = await readJson(req);
      const [dw, dh] = sizeArg();
      const w = Number(b.width ?? dw), h = Number(b.height ?? b.width ?? dh);
      checkSize(w, h);
      const name = String(b.name || 'Untitled').trim().slice(0, 60) || 'Untitled';
      const palette = b.palette ? [...new Set(b.palette.map(color).filter(Boolean))].slice(0, MAX_COLOURS) : null;
      const doc = makeDoc({ id: slug(b.id || name), name, width: w, height: h, palette });
      save(doc); broadcastAll('docs', docList());
      return send(res, 200, { ok: true, id: doc.id, name: doc.name, width: w, height: h });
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
      if (fs.existsSync(file)) fs.renameSync(file, path.join(DATA, 'trash', `${doc.id}-${Date.now()}.json`));
      docs.delete(doc.id);
      for (const c of doc.clients) sse(c, 'deleted', { id: doc.id, author: authorOf(b, req, url) });
      broadcastAll('docs', docList());
      return send(res, 200, { ok: true });
    }

    // Lospec palettes (fetched once, then cached in data/lospec/)
    if (req.method === 'GET' && p === '/api/lospec') {
      const all = await Promise.all(LOSPEC_PICKS.map(sl => lospec(sl).catch(() => null)));
      return send(res, 200, all.filter(Boolean));
    }
    const lm = /^\/api\/lospec\/([a-z0-9-]+)$/.exec(p);
    if (req.method === 'GET' && lm) return send(res, 200, await lospec(lm[1]));

    // references
    if (req.method === 'GET' && p === '/api/refs') return send(res, 200, listRefs());
    if (req.method === 'GET' && p.startsWith('/refs/')) {
      const name = refName(decodeURIComponent(p.slice(6)));
      return send(res, 200, fs.readFileSync(path.join(REFS, name)), REF_TYPES[path.extname(name).toLowerCase()]);
    }
    if (req.method === 'POST' && p === '/api/refs') {
      const name = refName(url.searchParams.get('name'));
      const buf = await readBody(req, 10e6);
      fs.mkdirSync(REFS, { recursive: true });
      fs.writeFileSync(path.join(REFS, name), buf);
      broadcastAll('refs', { author: url.searchParams.get('author') || 'anonymous', added: name });
      return send(res, 200, { ok: true, name });
    }
    if (req.method === 'POST' && p === '/api/refs/delete') {
      const b = await readJson(req);
      fs.rmSync(path.join(REFS, refName(b.name)), { force: true });
      broadcastAll('refs', { author: authorOf(b, req, url), removed: b.name });
      return send(res, 200, { ok: true });
    }

    // documents: /api/d/<id>/<route>, or the short /api/<route> for the default sprite (or ?doc=<id>)
    const m = /^\/api\/d\/([a-z0-9-]+)\/([\w.]+)$/.exec(p);
    if (m) return await docRoute(req, res, url, getDoc(m[1]), m[2]);
    const short = p.startsWith('/api/') && p.slice(5);
    if (short && LEGACY.has(short)) return await docRoute(req, res, url, getDoc(url.searchParams.get('doc') || DEFAULT_DOC()), short);

    throw httpError(404, `No route ${req.method} ${p}. See GET /AGENTS.md.`);
  } catch (e) {
    if (res.headersSent) return res.end();
    const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
    send(res, status, { error: e.code === 'ENOENT' ? 'Not found.' : e.message });
  }
});

loadAll();
server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log(`Tandem on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${addr.port}  (${docs.size} sprites, data ${DATA})`);
});
module.exports = { server };

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const [k, v] = a[i].slice(2).split('='); o[k] = v ?? a[++i]; }
  if (o.size) { const [w, h] = String(o.size).split('x'); o.width = w; o.height = h || w; }
  return o;
}
