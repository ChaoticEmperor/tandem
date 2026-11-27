// Measuring a sprite against a reference image: preparing the reference (one cell of a sheet,
// an enlarged image brought back to 1x, an opaque backdrop made transparent), a pixel diff, the
// reference's colours, and which pixels count as "dark". No dependencies.

const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const ALPHA = 128;                                    // a pixel is opaque from this alpha up
const hex = (r, g, b) => '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
const isKeyGreen = (r, g, b) => g > 170 && g > r * 1.6 && g > b * 1.6;   // as lint's key-green check

// ---------- colour ----------
// OKLab (Ottosson 2020): L is perceived lightness from 0 (black) to 1 (white), with hue-independent
// steps, unlike luma on the sRGB-encoded values, which calls a purple-tinted ink lighter than a grey
// one of the same perceived darkness.
function oklab(r, g, b) {
  const lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}
const okDist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

// Which colours of a picture count as dark (outline and deep shadow), decided from the art itself:
//  1. anything with OKLab L below DARK_L (0.33: just above #333333, the grey whose sRGB luma is
//     0.2, at 0.321; near-black inks such as #32222e (0.276) and #2c1d35 (0.261) fall well inside), and
//  2. on outlined art, the outline family: the commonest colour on the silhouette's edge, when it
//     covers at least 35% of the edge, is no lighter than the figure's median and has L under 0.5,
//     plus every colour at or below its lightness (+0.02), or within 0.06 of it in OKLab.
// A number passed as `cut` replaces both with a plain OKLab L cutoff (like lint's dark=).
const DARK_L = 0.33;
function darkRule(rgba, W, H, cut) {
  const colours = new Map(), edge = new Map(); let opaque = 0, cutout = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4; if (rgba[o + 3] < ALPHA) continue;
    const k = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]; opaque++;
    colours.set(k, (colours.get(k) || 0) + 1);
    let onEdge = false;
    for (const [dx, dy] of N4) {
      const a = x + dx, b = y + dy;
      if (a < 0 || b < 0 || a >= W || b >= H) onEdge = true;
      else if (rgba[(b * W + a) * 4 + 3] < ALPHA) { onEdge = true; cutout++; }
    }
    if (onEdge) edge.set(k, (edge.get(k) || 0) + 1);
  }
  const lab = new Map([...colours.keys()].map(k => [k, oklab(k >> 16, (k >> 8) & 255, k & 255)]));
  const keyHex = k => '#' + k.toString(16).padStart(6, '0');
  if (Number.isFinite(cut)) {
    const dark = new Set([...colours.keys()].filter(k => lab.get(k)[0] < cut));
    return { dark, rule: { cutL: cut, outline: null, colours: [...dark].sort((p, q) => colours.get(q) - colours.get(p)).slice(0, 16).map(keyHex), count: dark.size } };
  }
  // the figure's median lightness, weighted by pixel count
  const byL = [...colours].map(([k, n]) => [lab.get(k)[0], n]).sort((a, b) => a[0] - b[0]);
  let acc = 0, median = 0; for (const [L, n] of byL) { acc += n; if (acc >= opaque / 2) { median = L; break; } }
  const edgeTotal = [...edge.values()].reduce((s, n) => s + n, 0);
  const [topK, topN] = [...edge].sort((a, b) => b[1] - a[1])[0] || [];
  // A picture with no transparent pixels against it (a full-bleed floor tile) has no outline: its
  // "edge" is just the canvas border, so the commonest border colour would be its base colour.
  const outline = cutout > 0 && topK !== undefined && topN / edgeTotal >= 0.35 && lab.get(topK)[0] < 0.5 && lab.get(topK)[0] <= median ? topK : null;
  const dark = new Set();
  for (const k of colours.keys()) {
    const p = lab.get(k);
    if (p[0] < DARK_L || (outline !== null && (p[0] <= lab.get(outline)[0] + 0.02 || okDist(p, lab.get(outline)) < 0.06))) dark.add(k);
  }
  return { dark, rule: { cutL: DARK_L, outline: outline === null ? null : keyHex(outline), colours: [...dark].sort((p, q) => colours.get(q) - colours.get(p)).slice(0, 16).map(keyHex), count: dark.size } };
}

// ---------- preparing a reference ----------
// The largest k (2..16) for which every k x k block of the image is one colour: an enlarged
// reference. A 1x picture of real pixel art almost never passes even k = 2.
function blockScale(img) {
  const { width: W, height: H, rgba } = img;
  for (let k = 16; k >= 2; k--) {
    if (W % k || H % k || W / k < 4 || H / k < 4) continue;
    let ok = true;
    for (let y = 0; y < H && ok; y++) for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4, b = ((y - y % k) * W + (x - x % k)) * 4;
      if (rgba[o] !== rgba[b] || rgba[o + 1] !== rgba[b + 1] || rgba[o + 2] !== rgba[b + 2] || rgba[o + 3] !== rgba[b + 3]) { ok = false; break; }
    }
    if (ok) return k;
  }
  return 1;
}
function shrink(img, k) {
  const W = img.width / k, H = img.height / k, rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) rgba.set(img.rgba.subarray(((y * k) * img.width + x * k) * 4, ((y * k) * img.width + x * k) * 4 + 4), (y * W + x) * 4);
  return { width: W, height: H, rgba };
}
function crop(img, x0, y0, w, h) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) rgba.set(img.rgba.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4), y * w * 4);
  return { width: w, height: h, rgba };
}
// An opaque backdrop: the four corners opaque and one colour, or all four key green.
function backdropOf(img) {
  const { width: W, height: H, rgba } = img;
  const cs = [[0, 0], [W - 1, 0], [0, H - 1], [W - 1, H - 1]].map(([x, y]) => rgba.subarray((y * W + x) * 4, (y * W + x) * 4 + 4));
  if (cs.some(c => c[3] < ALPHA)) return null;
  if (cs.every(c => isKeyGreen(c[0], c[1], c[2]))) return { key: true, hex: hex(cs[0][0], cs[0][1], cs[0][2]) };
  if (cs.every(c => c[0] === cs[0][0] && c[1] === cs[0][1] && c[2] === cs[0][2])) return { key: false, rgb: [cs[0][0], cs[0][1], cs[0][2]], hex: hex(cs[0][0], cs[0][1], cs[0][2]) };
  return null;
}
// Clears the backdrop in place. A plain colour is cleared only where it joins the border, so white
// eyes inside a figure on a white backdrop survive; key green is cleared everywhere, as lint
// treats any leftover as background.
function clearBackdrop(img, bd) {
  const { width: W, height: H, rgba } = img;
  let cleared = 0;
  if (bd.key) {
    for (let i = 0; i < W * H; i++) { const o = i * 4; if (rgba[o + 3] >= ALPHA && isKeyGreen(rgba[o], rgba[o + 1], rgba[o + 2])) { rgba[o + 3] = 0; cleared++; } }
    return cleared;
  }
  const match = i => rgba[i * 4 + 3] >= ALPHA && rgba[i * 4] === bd.rgb[0] && rgba[i * 4 + 1] === bd.rgb[1] && rgba[i * 4 + 2] === bd.rgb[2];
  const stack = [];
  for (let x = 0; x < W; x++) stack.push(x, (H - 1) * W + x);
  for (let y = 0; y < H; y++) stack.push(y * W, y * W + W - 1);
  while (stack.length) {
    const i = stack.pop(); if (!match(i)) continue;
    rgba[i * 4 + 3] = 0; cleared++;
    const x = i % W, y = (i - x) / W;
    if (x > 0) stack.push(i - 1); if (x < W - 1) stack.push(i + 1); if (y > 0) stack.push(i - W); if (y < H - 1) stack.push(i + W);
  }
  return cleared;
}
const parseCell = s => { const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(String(s || '')); return m ? [Number(m[1]), Number(m[2])] : null; };

// img: a decoded image {width, height, rgba}. opts: crop ("x,y,w,h" at 1x, applied first), cell ("24x24", the frame size at 1x) and index
// (from 0, left to right then down). Returns a new image plus notes saying what was done to it.
// Throws {status, message} for a bad cell or index.
function prepareRef(img, opts = {}) {
  const notes = [], info = { stored: [img.width, img.height] };
  let out = { width: img.width, height: img.height, rgba: Uint8Array.from(img.rgba) };
  const k = blockScale(out);
  if (k > 1) {
    out = shrink(out, k); info.scale = k;
    notes.push(`The reference is enlarged ${k}× (every pixel a ${k}×${k} block); it is measured at 1× (${out.width}×${out.height}).`);
  }
  const bd = backdropOf(out);
  if (opts.crop !== undefined && opts.crop !== null && opts.crop !== '') {
    const c = String(opts.crop).split(',').map(Number);
    if (c.length !== 4 || !c.every(Number.isInteger) || c[0] < 0 || c[1] < 0 || c[2] < 1 || c[3] < 1 || c[0] + c[2] > out.width || c[1] + c[3] > out.height)
      throw Object.assign(new Error(`crop is x,y,w,h inside the reference, which is ${out.width}×${out.height}${k > 1 ? ' at 1×' : ''} (for example 0,0,${Math.min(16, out.width)},${Math.min(16, out.height)}).`), { status: 400 });
    out = crop(out, c[0], c[1], c[2], c[3]);
    info.crop = { x: c[0], y: c[1], w: c[2], h: c[3] };
    notes.push(`Cropped to ${c[2]}×${c[3]} at x ${c[0]}, y ${c[1]}${opts.cell ? '; the cell is counted inside the crop' : ''}.`);
  }
  if (opts.cell !== undefined && opts.cell !== null && opts.cell !== '') {
    const c = parseCell(opts.cell);
    if (!c || !c[0] || !c[1]) throw Object.assign(new Error('cell is the frame size, as WxH (for example 24x24).'), { status: 400 });
    const [cw, ch] = c, cols = Math.floor(out.width / cw), rows = Math.floor(out.height / ch);
    if (!cols || !rows) throw Object.assign(new Error(`A ${cw}×${ch} cell does not fit the reference, which is ${out.width}×${out.height}${k > 1 ? ` at 1× (stored ${img.width}×${img.height}, enlarged ${k}×)` : ''}.`), { status: 400 });
    const index = Number(opts.index ?? 0);
    if (!Number.isInteger(index) || index < 0 || index >= cols * rows) throw Object.assign(new Error(`index runs from 0 to ${cols * rows - 1} for a ${cols}×${rows} sheet of ${cw}×${ch} cells (left to right, then down).`), { status: 400 });
    const x = (index % cols) * cw, y = Math.floor(index / cols) * ch;
    out = crop(out, x, y, cw, ch);
    info.cell = { w: cw, h: ch, index, x, y, columns: cols, rows };
    notes.push(`Measured cell ${index} of a ${cols}×${rows} sheet of ${cw}×${ch} cells (at x ${x}, y ${y}).`);
  }
  if (bd) {
    const n = clearBackdrop(out, bd);
    if (n) {
      info.backdrop = bd.key ? 'key green' : bd.hex;
      notes.push(bd.key ? `The reference sits on key green: ${n} green pixels are treated as transparent.`
        : `The reference has an opaque ${bd.hex} backdrop (all four corners): ${n} pixels of it touching the border are treated as transparent.`);
    }
  }
  return { ...out, notes, info };
}

// ---------- the pixel diff ----------
// mine, theirs: images {width, height, rgba}; both are laid on a canvas of the larger size, aligned
// at the top left. Scores count pixels opaque (alpha >= 128) in either image:
//   exact      share whose colour matches exactly
//   silhouette IoU of the two opaque masks
//   placement  as exact after mapping each of my colours to the reference colour it most often
//              lands on: right shapes in the wrong colours still score
//   bestShift  the move of my frame (dx, dy within 2 px; + is right/down) that maximises exact
const MAX_MISMATCHES = 2000;
function diff(mine, theirs) {
  const W = Math.max(mine.width, theirs.width), H = Math.max(mine.height, theirs.height);
  const px = (img, x, y) => {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return -1;
    const o = (y * img.width + x) * 4;
    return img.rgba[o + 3] < ALPHA ? -1 : (img.rgba[o] << 16) | (img.rgba[o + 1] << 8) | img.rgba[o + 2];
  };
  const score = (dx, dy) => {   // my pixel at (x - dx, y - dy) lands on (x, y)
    let union = 0, both = 0, same = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const a = px(mine, x - dx, y - dy), b = px(theirs, x, y);
      if (a < 0 && b < 0) continue;
      union++; if (a >= 0 && b >= 0) { both++; if (a === b) same++; }
    }
    return { union, both, same };
  };
  const s = score(0, 0), ratio = (n, d) => (d ? +(n / d).toFixed(3) : 1);
  // placement: my colour -> its most frequent counterpart
  const co = new Map();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = px(mine, x, y), b = px(theirs, x, y);
    if (a < 0 || b < 0) continue;
    let m = co.get(a); if (!m) co.set(a, (m = new Map()));
    m.set(b, (m.get(b) || 0) + 1);
  }
  let placed = 0; const mapping = {};
  for (const [a, m] of co) { const [b, n] = [...m].sort((p, q) => q[1] - p[1])[0]; placed += n; mapping['#' + a.toString(16).padStart(6, '0')] = '#' + b.toString(16).padStart(6, '0'); }
  let best = { dx: 0, dy: 0, exact: ratio(s.same, s.union) };
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (!dx && !dy) continue;
    const t = score(dx, dy), e = ratio(t.same, t.union);
    if (e > best.exact) best = { dx, dy, exact: e };
  }
  const mismatches = []; let count = 0;
  const h6 = v => (v < 0 ? null : '#' + v.toString(16).padStart(6, '0'));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = px(mine, x, y), b = px(theirs, x, y);
    if (a === b) continue;
    count++; if (mismatches.length < MAX_MISMATCHES) mismatches.push([x, y, h6(a), h6(b)]);
  }
  const same = mine.width === theirs.width && mine.height === theirs.height;
  return {
    exact: ratio(s.same, s.union), silhouette: ratio(s.both, s.union), placement: ratio(placed, s.union),
    bestShift: best,
    size: { mine: [mine.width, mine.height], theirs: [theirs.width, theirs.height], same,
      ...(same ? {} : { note: `Sizes differ (yours ${mine.width}×${mine.height}, the reference ${theirs.width}×${theirs.height}); both are aligned at the top left on a ${W}×${H} canvas. Pass cell=WxH&index= to measure one cell of a sheet.` }) },
    pixels: { union: s.union, both: s.both, exact: s.same },
    colourMap: mapping,
    mismatchCount: count, truncated: count > mismatches.length, mismatches,
  };
}

// RGBA bytes for diff.png: my frame, each mismatched pixel framed in red (filled red below scale 4),
// with the reference's colour shown faintly where I left it empty.
function diffImage(mine, theirs, scale) {
  const W = Math.max(mine.width, theirs.width), H = Math.max(mine.height, theirs.height), s = scale;
  const at = (img, x, y) => (x < img.width && y < img.height ? (y * img.width + x) * 4 : -1);
  const opaque = (img, o) => o >= 0 && img.rgba[o + 3] >= ALPHA;
  const t = Math.max(1, Math.round(s / 8));
  return { width: W * s, height: H * s, pixel(X, Y, raw, o) {
    const x = Math.floor(X / s), y = Math.floor(Y / s), a = at(mine, x, y), b = at(theirs, x, y);
    const ao = opaque(mine, a), bo = opaque(theirs, b);
    const differs = ao !== bo || (ao && (mine.rgba[a] !== theirs.rgba[b] || mine.rgba[a + 1] !== theirs.rgba[b + 1] || mine.rgba[a + 2] !== theirs.rgba[b + 2]));
    if (ao) { raw[o] = mine.rgba[a]; raw[o + 1] = mine.rgba[a + 1]; raw[o + 2] = mine.rgba[a + 2]; raw[o + 3] = 255; }
    else if (differs && bo) { raw[o] = theirs.rgba[b]; raw[o + 1] = theirs.rgba[b + 1]; raw[o + 2] = theirs.rgba[b + 2]; raw[o + 3] = 90; }
    if (!differs) return;
    const lx = X % s, ly = Y % s;
    if (s < 4 || lx < t || ly < t || lx >= s - t || ly >= s - t) { raw[o] = 255; raw[o + 1] = 0; raw[o + 2] = 0; raw[o + 3] = 255; }
  } };
}

// The distinct opaque colours of an image, commonest first.
function paletteOf(img) {
  const counts = new Map(); let total = 0;
  for (let i = 0; i < img.width * img.height; i++) {
    const o = i * 4; if (img.rgba[o + 3] < ALPHA) continue;
    const k = (img.rgba[o] << 16) | (img.rgba[o + 1] << 8) | img.rgba[o + 2];
    counts.set(k, (counts.get(k) || 0) + 1); total++;
  }
  return { total, colours: [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([k, n]) => ({ hex: '#' + k.toString(16).padStart(6, '0'), count: n, share: +(n / total).toFixed(3) })) };
}

// darkRule for an indexed sprite (palette slots, -1 empty): which slots count as dark, by the same
// rule compare uses, so lint and compare agree. `cut` is the same optional OKLab L cutoff.
function darkSlots(slots, W, H, palette, cut) {
  const rgba = new Uint8Array(W * H * 4), key = palette.map(h => parseInt(h.slice(1, 7), 16));
  for (let i = 0; i < W * H; i++) { const v = slots[i]; if (v < 0) continue; const k = key[v];
    rgba[i * 4] = k >> 16; rgba[i * 4 + 1] = (k >> 8) & 255; rgba[i * 4 + 2] = k & 255; rgba[i * 4 + 3] = 255; }
  const { dark, rule } = darkRule(rgba, W, H, cut);
  const cutL = Number.isFinite(cut) ? cut : DARK_L;
  // slots not in the picture still get an answer by lightness, for a caller asking about any slot
  return { isDark: key.map((k, i) => dark.has(k) || oklab(k >> 16, (k >> 8) & 255, k & 255)[0] < cutL), rule };
}

module.exports = { oklab, darkRule, darkSlots, DARK_L, blockScale, prepareRef, parseCell, diff, diffImage, paletteOf, MAX_MISMATCHES };
