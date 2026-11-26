// Checks an agent (or a person) can run on a sprite: lint for common pixel-art faults, and
// statistics for comparing a sprite with a reference image. No dependencies.
const zlib = require('zlib');
const { darkRule, darkSlots, oklab } = require('./measure');

const EMPTY = -1;
const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const N8 = [...N4, [1, 1], [1, -1], [-1, 1], [-1, -1]];
const rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const lum = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
function dist(a, b) { const [r1, g1, b1] = rgb(a), [r2, g2, b2] = rgb(b), rm = (r1 + r2) / 2; return Math.sqrt((2 + rm / 256) * (r1 - r2) ** 2 + 4 * (g1 - g2) ** 2 + (2 + (255 - rm) / 256) * (b1 - b2) ** 2); }

// slots: palette slots of one flattened frame (or one layer); palette: hex strings.
// opts (all optional, to calibrate against approved art): flat (share of the figure one colour may
// cover before it is flagged, default 0.25), dark (an OKLab L cutoff for outline pixels; without it
// dark is read from the art by measure.darkRule, as compare does).
function lint(slots, W, H, palette, opts = {}) {
  const flatMax = opts.flat ?? 0.25, holeMax = opts.hole ?? 12;
  const { isDark, rule: darkInfo } = darkSlots(slots, W, H, palette, opts.dark);
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? EMPTY : slots[y * W + x]);
  const issues = [], doubles = [], specks = [];
  const add = (kind, severity, x, y, message) => issues.push({ kind, severity, x, y, points: [[x, y]], message });
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = at(x, y);
    if (v === EMPTY) continue;
    const n8 = N8.map(([dx, dy]) => at(x + dx, y + dy));
    // a pixel with nothing around it
    if (n8.every(n => n === EMPTY)) { add('stray', 'warn', x, y, 'Stray pixel: nothing touches it. Remove it, or connect it.'); continue; }
    // a single pixel of a colour none of its neighbours share (noise, unless it is a deliberate highlight)
    const filled = n8.filter(n => n !== EMPTY);
    if (filled.length >= 5 && !n8.includes(v)) specks.push([x, y]);
    // doubled corner on a 1-pixel line: exactly two same-colour side neighbours, at a right angle,
    // with the inner corner not this colour (the rule pixel-perfect pencils use)
    const same = N4.filter(([dx, dy]) => at(x + dx, y + dy) === v);
    if (same.length === 2) {
      const [a, b] = same;
      if (a[0] !== b[0] && a[1] !== b[1] && at(x + a[0] + b[0], y + a[1] + b[1]) !== v)
        doubles.push([x, y, isDark[v], filled.length <= 3, at(x - a[0] - b[0], y - a[1] - b[1]) === EMPTY]); // judged below
    }
  }
  const figure = slots.filter(v => v !== EMPTY).length;
  // leftover key green: a bright, green-dominant pixel (background trapped between parts)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = at(x, y); if (v === EMPTY) continue;
    const [r, g, b] = rgb(palette[v]);
    if (g > 170 && g > r * 1.6 && g > b * 1.6) add('key-green', 'warn', x, y, 'Leftover key green: a bright green pixel, often background trapped between parts. Clear it or recolour it.');
  }
  // holes: empty pixels the outside cannot reach (fully enclosed by the figure)
  const outside = new Uint8Array(W * H), stack = [];
  for (let x = 0; x < W; x++) { stack.push([x, 0], [x, H - 1]); }
  for (let y = 0; y < H; y++) { stack.push([0, y], [W - 1, y]); }
  while (stack.length) {
    const [x, y] = stack.pop();
    if (x < 0 || y < 0 || x >= W || y >= H) continue;
    const i = y * W + x; if (outside[i] || slots[i] !== EMPTY) continue;
    outside[i] = 1; for (const [dx, dy] of N4) stack.push([x + dx, y + dy]);
  }
  const seenHole = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    if (slots[i] !== EMPTY || outside[i] || seenHole[i]) continue;
    const pocket = [], st = [i]; seenHole[i] = 1;
    while (st.length) { const k = st.pop(); pocket.push(k); const kx = k % W, ky = Math.floor(k / W);
      for (const [dx, dy] of N4) { const a = kx + dx, b = ky + dy; if (a < 0 || b < 0 || a >= W || b >= H) continue; const j = b * W + a; if (!seenHole[j] && slots[j] === EMPTY && !outside[j]) { seenHole[j] = 1; st.push(j); } } }
    const k0 = pocket[0], small = pocket.length <= holeMax;
    issues.push({ kind: small ? 'hole' : 'gap', severity: small ? 'warn' : 'info', x: k0 % W, y: Math.floor(k0 / W), size: pocket.length, points: pocket.map(k => [k % W, Math.floor(k / W)]),
      message: small ? `Hole: an enclosed pocket of ${pocket.length} px shows through as a speck. Fill it.` : `Enclosed gap of ${pocket.length} px: fine if it is deliberate negative space (between an arm and the body, or the legs).` });
  }
  // contour gaps, on outlined art only: an edge pixel (touching the outside) that is not dark
  const edges = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = at(x, y); if (v === EMPTY) continue;
    if (N4.some(([dx, dy]) => { const a = x + dx, b = y + dy; return a < 0 || b < 0 || a >= W || b >= H || (slots[b * W + a] === EMPTY && outside[b * W + a]); })) edges.push([x, y, isDark[v]]);
  }
  const darkEdges = edges.filter(e => e[2]).length;
  // a selective outline: the edge drawn in a darker shade of the colour just inside it, not a gap
  const OL = palette.map(h => oklab(...rgb(h))[0]), edgeSet = new Set(edges.map(([x, y]) => y * W + x));
  const selective = (x, y) => {
    const inner = N4.map(([dx, dy]) => [x + dx, y + dy]).filter(([a, b]) => at(a, b) !== EMPTY && at(a, b) !== at(x, y) && !edgeSet.has(b * W + a)).map(([a, b]) => OL[at(a, b)]);
    return inner.length > 0 && OL[at(x, y)] <= Math.min(...inner) - 0.05;
  };
  if (edges.length && darkEdges / edges.length >= 0.7)
    for (const [x, y, dark] of edges) if (!dark && !selective(x, y)) add('contour-gap', 'warn', x, y, 'Gap in the outline: this edge pixel is not dark, unlike the rest of the outline.');
  if (specks.length) issues.push({ kind: 'speck', severity: 'info', count: specks.length, x: specks[0][0], y: specks[0][1], points: specks.slice(0, 200),
    message: `${specks.length} lone-colour pixel${specks.length === 1 ? '' : 's'} (no neighbour shares the colour): normal for highlights and texture, noise if there are many on flat areas.` });
  // doubled corners matter on lines: the outline (dark pixels) on outlined art, otherwise thin
  // one-pixel strokes. Inside textured fills the same shape is just texture.
  const isOutlined = edges.length && darkEdges / edges.length >= 0.7;
  // doubles: 'edge' judges only corners on the silhouette, for art whose interior lines are a deliberate style
  for (const [x, y, dark, thin, outerEmpty] of doubles) if ((opts.doubles !== 'edge' || edgeSet.has(y * W + x)) && (isOutlined ? dark : thin))
    add('double', 'warn', x, y, outerEmpty
      ? 'Doubled corner: this pixel makes the line two pixels thick at the turn. On this outside corner, removing it gives a clean diagonal step.'
      : 'Doubled corner on an inside turn: removing this pixel would open a hole. Recolour it with the neighbouring fill colour instead.');
  // flat fills: one colour covering too much of the figure
  const share = new Map(); for (const v of slots) if (v !== EMPTY) share.set(v, (share.get(v) || 0) + 1);
  for (const [v, n] of share) if (figure > 40 && n / figure > flatMax && !isDark[v])
    issues.push({ kind: 'flat', severity: 'info', slot: v, message: `Slot ${v} (${palette[v]}) covers ${Math.round(n / figure * 100)}% of the figure. Large flat areas read as unshaded; break them with a shade or a highlight.` });
  const used = new Set(slots.filter(s => s !== EMPTY));
  palette.forEach((h, i) => { if (!used.has(i)) issues.push({ kind: 'unused', severity: 'info', slot: i, message: `Slot ${i} (${h}) is not used in this view.` }); });
  for (let i = 0; i < palette.length; i++) for (let j = i + 1; j < palette.length; j++)
    if (used.has(i) && used.has(j) && dist(palette[i], palette[j]) < 22)
      issues.push({ kind: 'near', severity: 'warn', slots: [i, j], message: `Palette slots ${i} (${palette[i]}) and ${j} (${palette[j]}) are almost the same; merge them or make the step clearer. Slots count from 0, as in the API.` });
  const counts = issues.reduce((m, i) => ((m[i.kind] = (m[i.kind] || 0) + 1), m), {});
  // strays and specks as a share of the figure: converted or textured art carries some on purpose
  const strayShare = figure ? +(((counts.stray || 0) + specks.length) / figure).toFixed(3) : 0;
  counts.speck = specks.length; 
  return { issues, counts, colours: used.size, figure, strayShare, dark: darkInfo, outlined: edges.length ? darkEdges / edges.length >= 0.7 : false };
}

// Shape and colour statistics of an RGBA image (Uint8 array, 4 per pixel). opts.dark: an OKLab L
// cutoff for darkShare; without it "dark" is read from the art (measure.darkRule).
function stats(rgba, W, H, opts = {}) {
  const { dark: darkSet, rule: darkInfo } = darkRule(rgba, W, H, opts.dark);
  let x0 = W, y0 = H, x1 = -1, y1 = -1, opaque = 0, dark = 0;
  const colours = new Map();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    if (rgba[o + 3] < 128) continue;
    opaque++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    const key = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
    colours.set(key, (colours.get(key) || 0) + 1);
    if (darkSet.has(key)) dark++;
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
    darkShare: +(dark / Math.max(1, opaque)).toFixed(2), dark: darkInfo, edgeShare: +(edge / Math.max(1, opaque)).toFixed(2), top };
}

// What differs between a sprite and a reference, in words an agent can act on. When the two plainly
// differ in kind (width/height ratio apart by more than 1.6x, or one has over 3x the other's painted
// pixels), size and proportion advice would mislead, so it is replaced by one note saying so.
function compare(a, b) {
  const notes = [];
  const pct = (x, y) => Math.round((x / y - 1) * 100);
  const ratio = (x, y) => Math.max(x, y) / Math.max(1e-9, Math.min(x, y));
  const unlike = a.box && b.box && (ratio(a.aspect, b.aspect) > 1.6 || ratio(a.pixels, b.pixels) > 3);
  if (unlike) notes.push(`These may not be the same kind of subject: yours is ${a.box.w}×${a.box.h} with ${a.pixels} painted pixels, the reference ${b.box.w}×${b.box.h} with ${b.pixels}. Size and proportion advice is left out; compare one frame with the matching cell of a sheet (cell=WxH&index=), or pick a reference of the same subject.`);
  if (a.box && b.box && !unlike) {
    if (Math.abs(a.aspect - b.aspect) > 0.15) notes.push(`Shape: yours is ${a.box.w}×${a.box.h} (width/height ${a.aspect}), the reference ${b.box.w}×${b.box.h} (${b.aspect}). ${a.aspect > b.aspect ? 'Yours is wider and squatter.' : 'Yours is narrower and taller.'}`);
    const sz = pct(a.box.w * a.box.h, b.box.w * b.box.h);
    if (Math.abs(sz) > 20) notes.push(`Size: your drawing covers ${Math.abs(sz)}% ${sz > 0 ? 'more' : 'less'} area than the reference.`);
  }
  if (Math.abs(a.darkShare - b.darkShare) > 0.1) notes.push(`Dark pixels (outlines and shadow): ${Math.round(a.darkShare * 100)}% of yours, ${Math.round(b.darkShare * 100)}% of the reference. ${a.darkShare < b.darkShare ? 'The reference leans much more on dark lines to carve shapes.' : 'Yours is darker overall.'}`);
  if (a.box && b.box && !unlike) {
    const dh = Math.round((a.box.h / b.box.h - 1) * 100), dw = Math.round((a.box.w / b.box.w - 1) * 100);
    if (Math.abs(dh) > 5) notes.push(`Height: ${a.box.h} px against ${b.box.h} (${dh > 0 ? '+' : ''}${dh}%). Keep a standing figure within 5% of the reference's height.`);
    if (Math.abs(dw) > 20) notes.push(`Width: ${a.box.w} px against ${b.box.w} (${dw > 0 ? '+' : ''}${dw}%). Within 20% when standing; a stride or reach may be wider, and a lying body is measured by its length.`);
  }
  if (Math.abs(a.colours - b.colours) > 4) notes.push(`Colours: ${a.colours} in yours, ${b.colours} in the reference.`);
  if (!unlike && Math.abs(a.fill - b.fill) > 0.15) notes.push(`Fill: ${Math.round(a.fill * 100)}% of your bounding box is painted, ${Math.round(b.fill * 100)}% of the reference's. ${a.fill > b.fill ? 'Yours is more of a solid block; the reference has more gaps between parts.' : 'Yours is sparser.'}`);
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
