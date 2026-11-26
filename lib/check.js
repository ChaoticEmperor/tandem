// Checks an agent (or a person) can run on a sprite: lint for common pixel-art faults, and
// statistics for comparing a sprite with a reference image. No dependencies.
const zlib = require('zlib');

const EMPTY = -1;
const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const N8 = [...N4, [1, 1], [1, -1], [-1, 1], [-1, -1]];
const rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const lum = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
function dist(a, b) { const [r1, g1, b1] = rgb(a), [r2, g2, b2] = rgb(b), rm = (r1 + r2) / 2; return Math.sqrt((2 + rm / 256) * (r1 - r2) ** 2 + 4 * (g1 - g2) ** 2 + (2 + (255 - rm) / 256) * (b1 - b2) ** 2); }

// slots: palette slots of one flattened frame (or one layer); palette: hex strings.
function lint(slots, W, H, palette) {
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? EMPTY : slots[y * W + x]);
  const issues = [];
  const add = (kind, severity, x, y, message) => issues.push({ kind, severity, x, y, message });
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = at(x, y);
    if (v === EMPTY) continue;
    const n8 = N8.map(([dx, dy]) => at(x + dx, y + dy));
    // a pixel with nothing around it
    if (n8.every(n => n === EMPTY)) { add('stray', 'warn', x, y, 'Stray pixel: nothing touches it. Remove it, or connect it.'); continue; }
    // a single pixel of a colour none of its neighbours share (noise, unless it is a deliberate highlight)
    const filled = n8.filter(n => n !== EMPTY);
    if (filled.length >= 5 && !n8.includes(v)) add('speck', 'info', x, y, 'Lone colour: no neighbour shares it. Fine for a highlight; noise otherwise.');
    // doubled corner on a 1-pixel line: exactly two same-colour side neighbours, at a right angle,
    // with the inner corner not this colour (the rule pixel-perfect pencils use)
    const same = N4.filter(([dx, dy]) => at(x + dx, y + dy) === v);
    if (same.length === 2) {
      const [a, b] = same;
      if (a[0] !== b[0] && a[1] !== b[1] && at(x + a[0] + b[0], y + a[1] + b[1]) !== v)
        add('double', 'warn', x, y, 'Doubled corner: this pixel makes the line two pixels thick at the turn. Removing it gives a clean diagonal step.');
    }
  }
  const used = new Set(slots.filter(s => s !== EMPTY));
  palette.forEach((h, i) => { if (!used.has(i)) issues.push({ kind: 'unused', severity: 'info', slot: i, message: `Colour ${i + 1} (${h}) is not used in this view.` }); });
  for (let i = 0; i < palette.length; i++) for (let j = i + 1; j < palette.length; j++)
    if (used.has(i) && used.has(j) && dist(palette[i], palette[j]) < 22)
      issues.push({ kind: 'near', severity: 'warn', slots: [i, j], message: `Colours ${i + 1} (${palette[i]}) and ${j + 1} (${palette[j]}) are almost the same; merge them or make the step clearer.` });
  const counts = issues.reduce((m, i) => ((m[i.kind] = (m[i.kind] || 0) + 1), m), {});
  return { issues, counts, colours: used.size };
}

// Shape and colour statistics of an RGBA image (Uint8 array, 4 per pixel).
function stats(rgba, W, H) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1, opaque = 0, dark = 0;
  const colours = new Map();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    if (rgba[o + 3] < 128) continue;
    opaque++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    const key = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
    colours.set(key, (colours.get(key) || 0) + 1);
    if (lum([rgba[o], rgba[o + 1], rgba[o + 2]]) < 0.12) dark++;
  }
  // silhouette edge: opaque pixels with a transparent (or outside) 4-neighbour
  let edge = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4; if (rgba[o + 3] < 128) continue;
    if (N4.some(([dx, dy]) => { const a = x + dx, b = y + dy; return a < 0 || b < 0 || a >= W || b >= H || rgba[(b * W + a) * 4 + 3] < 128; })) edge++;
  }
  const top = [...colours].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => ({ hex: '#' + k.toString(16).padStart(6, '0'), share: +(n / Math.max(1, opaque)).toFixed(3) }));
  const bw = x1 >= 0 ? x1 - x0 + 1 : 0, bh = y1 >= 0 ? y1 - y0 + 1 : 0;
  return { canvas: [W, H], box: bw ? { x: x0, y: y0, w: bw, h: bh } : null, aspect: bh ? +(bw / bh).toFixed(2) : null,
    pixels: opaque, fill: bw ? +(opaque / (bw * bh)).toFixed(2) : 0, colours: colours.size,
    darkShare: +(dark / Math.max(1, opaque)).toFixed(2), edgeShare: +(edge / Math.max(1, opaque)).toFixed(2), top };
}

// What differs between a sprite and a reference, in words an agent can act on.
function compare(a, b) {
  const notes = [];
  const pct = (x, y) => Math.round((x / y - 1) * 100);
  if (a.box && b.box) {
    if (Math.abs(a.aspect - b.aspect) > 0.15) notes.push(`Shape: yours is ${a.box.w}×${a.box.h} (width/height ${a.aspect}), the reference ${b.box.w}×${b.box.h} (${b.aspect}). ${a.aspect > b.aspect ? 'Yours is wider and squatter.' : 'Yours is narrower and taller.'}`);
    const sz = pct(a.box.w * a.box.h, b.box.w * b.box.h);
    if (Math.abs(sz) > 20) notes.push(`Size: your drawing covers ${Math.abs(sz)}% ${sz > 0 ? 'more' : 'less'} area than the reference.`);
  }
  if (Math.abs(a.darkShare - b.darkShare) > 0.1) notes.push(`Dark pixels (outlines and shadow): ${Math.round(a.darkShare * 100)}% of yours, ${Math.round(b.darkShare * 100)}% of the reference. ${a.darkShare < b.darkShare ? 'The reference leans much more on dark lines to carve shapes.' : 'Yours is darker overall.'}`);
  if (Math.abs(a.colours - b.colours) > 4) notes.push(`Colours: ${a.colours} in yours, ${b.colours} in the reference.`);
  if (Math.abs(a.fill - b.fill) > 0.15) notes.push(`Fill: ${Math.round(a.fill * 100)}% of your bounding box is painted, ${Math.round(b.fill * 100)}% of the reference's. ${a.fill > b.fill ? 'Yours is more of a solid block; the reference has more gaps between parts.' : 'Yours is sparser.'}`);
  if (!notes.length) notes.push('Close on every measure: shape, size, darkness, colours and fill.');
  return notes;
}

// Minimal PNG decoder (8-bit greyscale, RGB, palette, grey+alpha, RGBA; not interlaced).
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('Not a PNG file.');
  let p = 8, W, H, depth, type, interlace, plte = null, trns = null; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), t = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (t === 'IHDR') { W = d.readUInt32BE(0); H = d.readUInt32BE(4); depth = d[8]; type = d[9]; interlace = d[12]; }
    else if (t === 'PLTE') plte = d; else if (t === 'tRNS') trns = d; else if (t === 'IDAT') idat.push(d); else if (t === 'IEND') break;
    p += 12 + len;
  }
  if (interlace) throw new Error('Interlaced PNGs are not supported; save it without interlacing.');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!ch) throw new Error('Unsupported PNG colour type.');
  if (depth !== 8 && !(type === 3 && depth < 8)) throw new Error('Only 8-bit PNGs (and palette PNGs) are supported.');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = type === 3 && depth < 8 ? 1 : ch, stride = type === 3 && depth < 8 ? Math.ceil(W * depth / 8) : W * ch;
  const px = Buffer.alloc(stride * H); let prev = Buffer.alloc(stride);
  for (let y = 0; y < H; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = px.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      out[i] = (line[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
    }
    prev = out;
  }
  const rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    if (type === 3) {
      const bits = depth, byte = px[y * stride + Math.floor(x * bits / 8)], idx = depth < 8 ? (byte >> (8 - bits - (x * bits) % 8)) & ((1 << bits) - 1) : px[y * stride + x];
      rgba[o] = plte[idx * 3]; rgba[o + 1] = plte[idx * 3 + 1]; rgba[o + 2] = plte[idx * 3 + 2]; rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else {
      const s = y * stride + x * ch;
      if (type === 0) { rgba[o] = rgba[o + 1] = rgba[o + 2] = px[s]; rgba[o + 3] = 255; }
      else if (type === 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = px[s]; rgba[o + 3] = px[s + 1]; }
      else { rgba[o] = px[s]; rgba[o + 1] = px[s + 1]; rgba[o + 2] = px[s + 2]; rgba[o + 3] = type === 6 ? px[s + 3] : 255; }
    }
  }
  return { width: W, height: H, rgba };
}

module.exports = { lint, stats, compare, decodePng };
