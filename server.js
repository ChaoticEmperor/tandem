#!/usr/bin/env node
// Tandem: a pixel editor that a person and an agent edit at the same time.
// Zero dependencies. Browsers get live updates over Server-Sent Events; everyone
// (browser, agent, CLI) writes through the same small HTTP API.

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port || process.env.TANDEM_PORT || 7480);
// Localhost only by default: there is no auth. Pass --host 0.0.0.0 to share on the LAN.
const HOST = args.host || process.env.TANDEM_HOST || '127.0.0.1';
const DATA = path.resolve(args.data || path.join(__dirname, 'data', 'canvas.json'));
const REFS = path.join(path.dirname(DATA), 'refs');
const REF_TYPES = { '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const MAX_SIDE = 256;
const HISTORY = 500;

// ---------- state ----------
let canvas = load() || blank(Number(args.width || 32), Number(args.height || 32), null);
if (args.width || args.height) {
  const w = Number(args.width || canvas.width), h = Number(args.height || canvas.height);
  if (w !== canvas.width || h !== canvas.height) canvas = resized(canvas, w, h);
}
let history = []; // [{author, changes:[[i, before, after]]}]
const clients = new Set();
const presence = new Map(); // author -> {author, x, y, kind, at}

function blank(width, height, fill) {
  checkSize(width, height);
  return { width, height, pixels: new Array(width * height).fill(fill ?? null), version: 0, updatedAt: Date.now() };
}
function resized(old, width, height, fill = null) {
  const next = blank(width, height, fill);
  for (let y = 0; y < Math.min(height, old.height); y++)
    for (let x = 0; x < Math.min(width, old.width); x++) next.pixels[y * width + x] = old.pixels[y * old.width + x];
  next.version = old.version + 1;
  return next;
}
function checkSize(w, h) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > MAX_SIDE || h > MAX_SIDE)
    throw httpError(400, `width and height must be whole numbers from 1 to ${MAX_SIDE}`);
}
function load() {
  try { const c = JSON.parse(fs.readFileSync(DATA, 'utf8')); checkSize(c.width, c.height); return c; } catch { return null; }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(DATA), { recursive: true });
    const tmp = DATA + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(canvas));
    fs.renameSync(tmp, DATA);
  }, 300);
}

// ---------- colours ----------
const COLOR_RE = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i;
function color(c) {
  if (c === null || c === undefined || c === '' || c === 'transparent' || c === 'none') return null;
  if (typeof c !== 'string') throw httpError(400, `bad colour ${JSON.stringify(c)}`);
  let s = c.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + [...s.slice(1)].map(ch => ch + ch).join('');
  if (!COLOR_RE.test(s)) throw httpError(400, `bad colour ${JSON.stringify(c)}: use #rgb, #rrggbb, #rrggbbaa or null`);
  if (s.length === 9 && s.endsWith('ff')) s = s.slice(0, 7);
  return s;
}

// ---------- edits ----------
function inBounds(x, y) { return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < canvas.width && y < canvas.height; }
function commit(author, writes, label) {
  // writes: Map index -> colour. Only real changes are recorded and broadcast.
  const changes = [];
  for (const [i, after] of writes) {
    const before = canvas.pixels[i];
    if (before !== after) { canvas.pixels[i] = after; changes.push([i, before, after]); }
  }
  if (!changes.length) return { changed: 0, version: canvas.version };
  canvas.version++;
  canvas.updatedAt = Date.now();
  history.push({ author, label, changes });
  if (history.length > HISTORY) history.shift();
  broadcast('op', { author, label, version: canvas.version, pixels: changes.map(([i, , a]) => [i % canvas.width, Math.floor(i / canvas.width), a]) });
  touch(author, changes[changes.length - 1][0], 'edit');
  save();
  return { changed: changes.length, version: canvas.version };
}
function put(writes, x, y, c) { if (inBounds(x, y)) writes.set(y * canvas.width + x, c); }

const ops = {
  pixels(b) {
    const list = b.pixels;
    if (!Array.isArray(list)) throw httpError(400, 'pixels must be a list of [x, y, colour] or {x, y, color}');
    const w = new Map();
    for (const p of list) {
      const [x, y, c] = Array.isArray(p) ? p : [p.x, p.y, p.color ?? p.colour];
      put(w, x, y, color(c));
    }
    return w;
  },
  rect(b) {
    const { x, y, w: rw, h: rh } = b, c = color(b.color ?? b.colour), w = new Map();
    for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++)
      if (!b.outline || i === 0 || j === 0 || i === rw - 1 || j === rh - 1) put(w, x + i, y + j, c);
    return w;
  },
  line(b) {
    let { x0, y0, x1, y1 } = b; const c = color(b.color ?? b.colour), w = new Map();
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (let n = 0; n < 4 * MAX_SIDE; n++) {
      put(w, x0, y0, c);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
    return w;
  },
  fill(b) {
    const { x, y } = b, c = color(b.color ?? b.colour), w = new Map();
    if (!inBounds(x, y)) throw httpError(400, 'fill point is outside the canvas');
    const W = canvas.width, target = canvas.pixels[y * W + x];
    if (target === c) return w;
    const seen = new Uint8Array(canvas.pixels.length), stack = [y * W + x];
    while (stack.length) {
      const i = stack.pop();
      if (seen[i] || canvas.pixels[i] !== target) continue;
      seen[i] = 1; w.set(i, c);
      const px = i % W;
      if (px > 0) stack.push(i - 1);
      if (px < W - 1) stack.push(i + 1);
      if (i >= W) stack.push(i - W);
      if (i + W < canvas.pixels.length) stack.push(i + W);
    }
    return w;
  },
  // Paint text rows at (x, y). Each character maps through `legend`; characters
  // missing from it (default "." and " ") are skipped, so the sprite keeps what is under it.
  rows(b) {
    const { x = 0, y = 0, rows, legend = {} } = b, w = new Map();
    if (!Array.isArray(rows)) throw httpError(400, 'rows must be a list of strings');
    const map = new Map(Object.entries(legend).map(([k, v]) => [k, color(v)]));
    rows.forEach((row, j) => [...row].forEach((ch, i) => { if (map.has(ch)) put(w, x + i, y + j, map.get(ch)); }));
    return w;
  },
};

function undo(author) {
  for (let k = history.length - 1; k >= 0; k--) {
    if (history[k].author !== author) continue;
    const [entry] = history.splice(k, 1);
    const w = new Map();
    // Only restore pixels nobody has painted over since.
    for (const [i, before, after] of entry.changes) if (canvas.pixels[i] === after) w.set(i, before);
    const res = commit(author, w, 'undo ' + (entry.label || ''));
    if (res.changed) history.pop(); // an undo is not itself undoable
    return { ...res, undid: entry.label };
  }
  return { changed: 0, version: canvas.version, undid: null };
}

// ---------- presence + events ----------
function touch(author, i, kind) {
  presence.set(author, { author, x: i % canvas.width, y: Math.floor(i / canvas.width), kind, at: Date.now() });
  broadcast('presence', [...presence.values()]);
}
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
  const now = Date.now(); let gone = false;
  for (const [k, p] of presence) if (now - p.at > 5 * 60_000) { presence.delete(k); gone = true; }
  if (gone) broadcast('presence', [...presence.values()]);
}, 20_000);

// ---------- views for agents ----------
function rowsOf() {
  const out = [];
  for (let y = 0; y < canvas.height; y++) out.push(canvas.pixels.slice(y * canvas.width, (y + 1) * canvas.width));
  return out;
}
const GLYPHS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@$%&*+=?!';
function ascii() {
  const legend = new Map();
  const lines = rowsOf().map(r => r.map(c => {
    if (c === null) return '.';
    if (!legend.has(c)) legend.set(c, GLYPHS[legend.size] || '#');
    return legend.get(c);
  }).join(''));
  const head = [`# ${canvas.width}x${canvas.height} v${canvas.version}  ('.' = empty, x right, y down)`];
  for (const [c, g] of legend) head.push(`${g}=${c}`);
  return head.join('\n') + '\n\n' + lines.join('\n') + '\n';
}
function png(scale = 1, grid = false) {
  scale = Math.max(1, Math.min(64, Math.floor(scale)));
  const W = canvas.width * scale, H = canvas.height * scale;
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const c = canvas.pixels[Math.floor(y / scale) * canvas.width + Math.floor(x / scale)];
      const o = y * (W * 4 + 1) + 1 + x * 4;
      if (grid && scale >= 4 && (x % scale === 0 || y % scale === 0)) { raw[o] = 128; raw[o + 1] = 128; raw[o + 2] = 128; raw[o + 3] = 90; }
      if (c) {
        raw[o] = parseInt(c.slice(1, 3), 16); raw[o + 1] = parseInt(c.slice(3, 5), 16); raw[o + 2] = parseInt(c.slice(5, 7), 16);
        raw[o + 3] = c.length === 9 ? parseInt(c.slice(7, 9), 16) : 255;
      }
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

// ---------- http ----------
// ---------- references ----------
function refName(raw) {
  const base = path.basename(String(raw || '')).replace(/[^\w.\- ]+/g, '_').slice(0, 80);
  if (!REF_TYPES[path.extname(base).toLowerCase()]) throw httpError(400, 'a reference must be .png, .gif, .jpg or .webp');
  return base;
}
function listRefs() {
  try {
    return fs.readdirSync(REFS).filter(f => REF_TYPES[path.extname(f).toLowerCase()]).sort()
      .map(f => { const st = fs.statSync(path.join(REFS, f)); return { name: f, url: `/refs/${encodeURIComponent(f)}?v=${Math.round(st.mtimeMs)}`, bytes: st.size }; });
  } catch { return []; }
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > max) { reject(httpError(413, 'file too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body, null, 1) + '\n' : body;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 5e6) reject(httpError(413, 'body too large')); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(httpError(400, 'body is not JSON')); } });
  });
}
function state() { return { width: canvas.width, height: canvas.height, version: canvas.version, updatedAt: canvas.updatedAt, rows: rowsOf() }; }
const authorOf = (b, req) => String(b.author || req.headers['x-tandem-author'] || 'anonymous').slice(0, 40);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST' }); return res.end(); }
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'index.html')), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/AGENTS.md') return send(res, 200, fs.readFileSync(path.join(__dirname, 'AGENTS.md')), 'text/markdown; charset=utf-8');
    if (req.method === 'GET' && p === '/api/canvas') return send(res, 200, state());
    if (req.method === 'GET' && p === '/api/canvas.txt') return send(res, 200, ascii(), 'text/plain; charset=utf-8');
    if (req.method === 'GET' && p === '/api/canvas.png') return send(res, 200, png(Number(url.searchParams.get('scale') || 1), url.searchParams.has('grid')), 'image/png');
    if (req.method === 'GET' && p === '/api/refs') return send(res, 200, listRefs());
    if (req.method === 'GET' && p.startsWith('/refs/')) {
      const name = refName(decodeURIComponent(p.slice(6)));
      return send(res, 200, fs.readFileSync(path.join(REFS, name)), REF_TYPES[path.extname(name).toLowerCase()]);
    }
    if (req.method === 'POST' && p === '/api/refs') {
      const name = refName(url.searchParams.get('name'));
      const buf = await readRaw(req, 10e6);
      fs.mkdirSync(REFS, { recursive: true });
      fs.writeFileSync(path.join(REFS, name), buf);
      broadcast('refs', { author: url.searchParams.get('author') || 'anonymous', added: name });
      return send(res, 200, { ok: true, name });
    }
    if (req.method === 'GET' && p === '/api/presence') return send(res, 200, [...presence.values()]);
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'access-control-allow-origin': '*' });
      res.write(`event: reset\ndata: ${JSON.stringify(state())}\n\n`);
      res.write(`event: presence\ndata: ${JSON.stringify([...presence.values()])}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST') {
      const b = await readJson(req);
      const author = authorOf(b, req);
      if (p === '/api/canvas') {
        const w = Number(b.width ?? canvas.width), h = Number(b.height ?? canvas.height);
        checkSize(w, h);
        const fill = color(b.fill);
        canvas = b.keep ? resized(canvas, w, h, fill) : { ...blank(w, h, fill), version: canvas.version + 1 };
        history = [];
        save();
        broadcast('reset', { ...state(), author });
        return send(res, 200, { ok: true, width: w, height: h, version: canvas.version });
      }
      if (p === '/api/refs/delete') {
        fs.rmSync(path.join(REFS, refName(b.name)), { force: true });
        broadcast('refs', { author, removed: b.name });
        return send(res, 200, { ok: true });
      }
      if (p === '/api/undo') return send(res, 200, { ok: true, ...undo(author) });
      if (p === '/api/presence') {
        const x = Number(b.x), y = Number(b.y);
        if (inBounds(x, y)) touch(author, y * canvas.width + x, b.kind || 'cursor');
        else { presence.delete(author); broadcast('presence', [...presence.values()]); }
        return send(res, 200, { ok: true });
      }
      const op = p.startsWith('/api/') && ops[p.slice(5)];
      if (op) return send(res, 200, { ok: true, ...commit(author, op(b), p.slice(5)) });
    }
    send(res, 404, { error: `no route ${req.method} ${p}; see GET /AGENTS.md` });
  } catch (e) {
    send(res, e.status || (e.code === 'ENOENT' ? 404 : 500), { error: e.code === 'ENOENT' ? 'not found' : e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Tandem on http://localhost:${PORT}  (${canvas.width}x${canvas.height}, data ${DATA})`);
});

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const [k, v] = a[i].slice(2).split('='); o[k] = v ?? a[++i]; }
  if (o.size) { const [w, h] = String(o.size).split('x'); o.width = w; o.height = h || w; }
  return o;
}
