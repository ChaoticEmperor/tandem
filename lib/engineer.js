// Craft checks from the pixel-art-engineer rules: staircases, banding, pillow shading, outer-edge
// anti-aliasing, light direction, colour ramps in OKLab, readability on test backdrops, and, across
// frames, ground-line swim, pixel flashing and frame timing. They complement lib/check.js (hygiene:
// strays, holes, doubled corners). Each issue has a `kind`, a `severity`, coordinates and a fix.
// No dependencies. Every threshold is an option (see DEFAULTS) so it can be tuned to approved art.

const { darkSlots } = require('./measure');

const EMPTY = -1;
const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
// Clockwise on screen (y runs down): E, SE, S, SW, W, NW, N, NE.
const D8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const TICK = 1000 / 60;

const DEFAULTS = {
  jaggy: 1.2, // log2 jump in step length that makes a staircase step a kink (1-2-1 passes, 1-3-1 fails)
  jaggyMin: 5, // fewest steps a slope needs before its steps are judged
  jaggyRun: 3, // longest step still read as part of a slope (longer runs are flat edges)
  band: 0.5, // share of a ring one colour must cover to count as an outline-hugging band
  bandMin: 12, // fewest pixels in such a band
  superMin: 3, // rows of a constant-width diagonal shade band before it reads as super-pixels
  pillow: 0.08, // OKLab lightness by which the middle must outshine the rim for pillow shading
  lightMin: 0.2, // light-direction strength (0 to 1) under which no direction is reported
  deltaE: 0.03, // OKLab distance under which two used colours are near-duplicates
  rampRatio: 4, // largest / smallest lightness step in one ramp before it is uneven
  backdrop: 0.1, // OKLab distance from a backdrop under which an edge pixel is hard to see
  backdropShare: 0.4, // share of the silhouette edge that may be hard to see on one backdrop
  ground: 2, // body pixels a row needs to count as the ground line
  ms: 1, // milliseconds a frame duration may be off a whole number of 60 Hz ticks
};
const BACKDROPS = { grey: '#808080', brown: '#5b4a3a' };

// ---------- colour ----------
const rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const alpha = h => (h.length === 9 ? parseInt(h.slice(7, 9), 16) : 255);
const lum = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
function oklab(hex) {
  const [r, g, b] = rgb(hex).map(c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}
const dE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const chroma = p => Math.hypot(p[1], p[2]);
const hue = p => (Math.atan2(p[2], p[1]) * 180 / Math.PI + 360) % 360;
const hueGap = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const r3 = v => Math.round(v * 1000) / 1000;
const compass = (x, y) => {
  const a = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; // 0 = right, 90 = down
  return ['right', 'bottom-right', 'bottom', 'bottom-left', 'left', 'top-left', 'top', 'top-right'][Math.round(a / 45) % 8];
};

// ---------- geometry shared by the checks ----------
function geometry(slots, W, H, palette, o) {
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? EMPTY : slots[y * W + x]);
  const lab = palette.map(oklab), L = lab.map(p => p[0]);
  // which slots are outline and deep shadow: the rule compare and check.js use (o.dark: an OKLab L cutoff)
  const dark = darkSlots(slots, W, H, palette, o.dark).isDark;
  // depth: 1 on the silhouette edge, 2 the ring inside it, and so on (4-neighbour steps from empty)
  const depth = new Int32Array(W * H), queue = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (at(x, y) === EMPTY) continue;
    // the canvas border is not an edge: a tile or a sprite cut off at the border goes on past it
    if (N4.some(([dx, dy]) => { const a = x + dx, b = y + dy; return a >= 0 && b >= 0 && a < W && b < H && slots[b * W + a] === EMPTY; })) { depth[y * W + x] = 1; queue.push(y * W + x); }
  }
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q], x = i % W, y = (i - x) / W;
    for (const [dx, dy] of N4) {
      const a = x + dx, b = y + dy; if (a < 0 || b < 0 || a >= W || b >= H) continue;
      const j = b * W + a; if (slots[j] !== EMPTY && !depth[j]) { depth[j] = depth[i] + 1; queue.push(j); }
    }
  }
  const D = (x, y) => depth[Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))];
  // outward normal from the depth field (points toward the nearest edge)
  const normal = (x, y) => {
    let nx = D(x - 1, y) - D(x + 1, y), ny = D(x, y - 1) - D(x, y + 1);
    if (!nx && !ny) { nx = D(x - 1, y - 1) + D(x - 1, y + 1) - D(x + 1, y - 1) - D(x + 1, y + 1); ny = D(x - 1, y - 1) + D(x + 1, y - 1) - D(x - 1, y + 1) - D(x + 1, y + 1); }
    const m = Math.hypot(nx, ny); return m ? [nx / m, ny / m] : null;
  };
  let edges = 0, darkEdges = 0, figure = 0, maxDepth = 0;
  for (let i = 0; i < W * H; i++) if (slots[i] !== EMPTY) {
    figure++; if (depth[i] > maxDepth) maxDepth = depth[i];
    if (depth[i] === 1) { edges++; if (dark[slots[i]]) darkEdges++; }
  }
  const outlined = edges > 0 && darkEdges / edges >= 0.7;
  return { at, lab, L, dark, depth, D, normal, figure, maxDepth, outlined, first: outlined ? 2 : 1, edges };
}

// Moore-neighbour trace of the outer boundary of the 8-connected component holding (sx, sy),
// which must be its topmost-leftmost pixel. Returns the boundary pixels in clockwise order.
function trace(member, sx, sy, limit) {
  const pts = [[sx, sy]];
  let x = sx, y = sy, back = 4, firstDir = -1;
  for (let guard = 0; guard < limit; guard++) {
    let found = -1;
    for (let k = 1; k <= 8; k++) { const d = (back + k) % 8; if (member(x + D8[d][0], y + D8[d][1])) { found = d; break; } }
    if (found < 0) break;
    if (x === sx && y === sy && found === firstDir) break;
    if (firstDir < 0) firstDir = found;
    x += D8[found][0]; y += D8[found][1]; back = (found + 4) % 8;
    pts.push([x, y]);
  }
  if (pts.length > 1 && pts[pts.length - 1][0] === sx && pts[pts.length - 1][1] === sy) pts.pop();
  return pts;
}

// Split a closed contour into monotone slopes (x and y each move one way only), then each slope
// into steps: maximal runs of pixels in one row (h) or one column (v).
function slopes(pts) {
  const n = pts.length; if (n < 4) return [];
  const mv = k => [pts[(k + 1) % n][0] - pts[k][0], pts[(k + 1) % n][1] - pts[k][1]];
  // start where a reversal happens so no slope wraps round the start
  const breaksAt = k => { const [ax, ay] = mv((k - 1 + n) % n), [bx, by] = mv(k); return ax * bx < 0 || ay * by < 0; };
  let s0 = 0; for (let k = 0; k < n; k++) if (breaksAt(k)) { s0 = k; break; }
  const out = []; let cur = [], sx = 0, sy = 0;
  for (let t = 0; t < n; t++) {
    const k = (s0 + t) % n, [dx, dy] = mv(k);
    if ((dx && sx && Math.sign(dx) !== sx) || (dy && sy && Math.sign(dy) !== sy)) { cur.push(k); out.push(cur); cur = []; sx = 0; sy = 0; }
    if (!cur.length) cur.push(k);
    if (dx) sx = Math.sign(dx); if (dy) sy = Math.sign(dy);
    cur.push((k + 1) % n);
  }
  if (cur.length) out.push(cur);
  return out.map(idx => {
    const steps = []; let run = { o: null, pts: [pts[idx[0]]] };
    for (let i = 1; i < idx.length; i++) {
      const p = pts[idx[i]], q = pts[idx[i - 1]], dx = p[0] - q[0], dy = p[1] - q[1];
      const o = dx && dy ? 'd' : dy ? 'v' : 'h';
      if (o === 'd') { steps.push(run); run = { o: null, pts: [p] }; }
      else if (run.o === null || run.o === o) { run.o = o; run.pts.push(p); }
      else { steps.push(run); run = { o, pts: [q, p] }; } // a square corner: both runs share the corner pixel
    }
    steps.push(run);
    return steps.map(s => { const len = s.pts.length; return { ...s, n: len, t: len === 1 ? 0 : s.o === 'h' ? -Math.log2(len) : Math.log2(len) }; });
  });
}

// ---------- static checks (one frame) ----------
function lint(slots, W, H, palette, opts = {}) {
  const o = { ...DEFAULTS, ...clean(opts) };
  const g = geometry(slots, W, H, palette, o);
  const issues = [];
  const add = (kind, severity, points, message, extra = {}) => issues.push({ kind, severity, x: points[0]?.[0], y: points[0]?.[1], points, message, ...extra });
  const used = [...new Set(slots.filter(s => s !== EMPTY))];
  if (g.figure) {
    jaggies(slots, W, H, g, o, add);
    banding(slots, W, H, g, o, add);
    superPixels(slots, W, H, g, o, add);
    edgeAA(slots, W, H, palette, g, o, add);
    backdrops(slots, W, H, palette, g, o, add);
  }
  const light = lightDirection(slots, W, H, g, o);
  if (g.figure) pillow(slots, W, H, g, o, light, add);
  ramps(slots, W, H, palette, used, g, o, add);
  return summarise(issues, { light: light ? { dx: light.dx, dy: light.dy, from: light.from, strength: light.strength } : null });
}

function jaggies(slots, W, H, g, o, add) {
  const member = (x, y) => g.at(x, y) !== EMPTY;
  const seen = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (slots[i] === EMPTY || seen[i]) continue;
    // mark the component so it is traced once
    const st = [i]; seen[i] = 1; let size = 0;
    while (st.length) { const k = st.pop(); size++; const kx = k % W, ky = (k - kx) / W;
      for (const [dx, dy] of D8) { const a = kx + dx, b = ky + dy; if (a < 0 || b < 0 || a >= W || b >= H) continue; const j = b * W + a; if (!seen[j] && slots[j] !== EMPTY) { seen[j] = 1; st.push(j); } } }
    if (size < 12) continue;
    for (const steps of slopes(trace(member, x, y, 8 * W * H))) {
      if (steps.length < o.jaggyMin) continue;
      // steps at both ends are cut short by the turn, so only inner steps are judged
      for (let k = 2; k < steps.length - 2; k++) {
        const a = steps[k - 1].t, b = steps[k].t, c = steps[k + 1].t;
        const up = b - a, down = c - b;
        if (up * down >= 0) continue; // still progressing one way: a clean slope or curve
        // only where the edge is meant to be a slope: runs of 4+ are flat edges, and a step in one is a shape change
        if (steps.slice(k - 2, k + 3).some(s => s.n > o.jaggyRun)) continue;
        // where two parts of different colours meet, the edge changes direction on purpose
        const cols = s => new Set(s.pts.map(([px, py]) => slots[py * W + px]));
        const mid = cols(steps[k]), side = new Set([...cols(steps[k - 1]), ...cols(steps[k + 1])]);
        if (![...mid].some(v => side.has(v))) continue;
        if (Math.min(Math.abs(up), Math.abs(down)) < 0.5 || Math.max(Math.abs(up), Math.abs(down)) < o.jaggy) continue;
        const seq = steps.slice(Math.max(1, k - 2), Math.min(steps.length - 1, k + 3)).map(s => (s.o === 'v' ? s.n + 'v' : s.n)).join('-');
        add('jaggy', 'warn', steps[k].pts, `Jaggy step: on this slope the steps run ${seq} (h = pixels in a row, v = in a column). Even them out: one step length on a straight edge (or a regular 2-1-2-1), lengths that grow or shrink steadily on a curve (4-3-2-1-1-2-3-4). Move this step's pixels.`, { steps: seq });
      }
    }
  }
}

// Outline-hugging bands: one shade tracing a ring parallel to the outline all the way round.
function banding(slots, W, H, g, o, add) {
  const rings = new Map(); // depth -> {total, byColour: Map(slot -> {n, quads:Set, pts})}
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, d = g.depth[i]; if (!d || d < 2) continue;
    const r = rings.get(d) || { total: 0, by: new Map() }; rings.set(d, r); r.total++;
    const v = slots[i], e = r.by.get(v) || { n: 0, q: [0, 0, 0, 0], pts: [] }; r.by.set(v, e);
    e.n++; e.pts.push([x, y]);
    const nv = g.normal(x, y); if (nv) e.q[Math.abs(nv[0]) > Math.abs(nv[1]) ? (nv[0] > 0 ? 0 : 2) : (nv[1] > 0 ? 1 : 3)]++;
  }
  const totals = new Map(); for (const v of slots) if (v !== EMPTY) totals.set(v, (totals.get(v) || 0) + 1);
  for (const [d, r] of rings) for (const [v, e] of r.by) {
    if (e.n < o.bandMin || e.n < o.band * r.total || e.n < 0.6 * totals.get(v)) continue;
    if (e.q.some(c => c < 2)) continue; // lit from one side, not a ring
    if (d > g.first && r.total < 8) continue;
    add('banding', 'warn', e.pts, `Banding: slot ${v} runs as a ring ${d - 1} px inside the edge on every side (${e.n} px), parallel to the outline. It reads as a second outline. Break it: keep the shade on the side away from the light, vary its width, or let it merge into the fill.`, { slot: v, depth: d });
  }
}

// Diagonal shade bands of constant width whose two edges step together: they read as chunky
// pseudo-pixels ("super-pixels") rather than a gradient.
function superPixels(slots, W, H, g, o, add) {
  const runs = []; // per row: [x0, len, slot, leftSlot, rightSlot]
  for (let y = 0; y < H; y++) { const row = []; let x = 0;
    while (x < W) { const v = slots[y * W + x]; let e = x; while (e + 1 < W && slots[y * W + e + 1] === v) e++;
      if (v !== EMPTY && x > 0 && e < W - 1) { const l = slots[y * W + x - 1], r = slots[y * W + e + 1]; if (l !== EMPTY && r !== EMPTY && l !== r && !g.dark[v]) row.push([x, e - x + 1, v, l, r]); }
      x = e + 1; }
    runs.push(row); }
  const used = new Set();
  for (let y = 0; y < H; y++) for (const r0 of runs[y]) {
    const key0 = y * W + r0[0]; if (used.has(key0)) continue;
    const chain = [[y, r0]]; let shift = 0;
    for (let yy = y + 1; yy < H; yy++) {
      const [py, p] = chain[chain.length - 1];
      const nx = runs[yy].find(r => r[2] === p[2] && r[1] === p[1] && r[3] === p[3] && r[4] === p[4] && r[0] !== p[0] && Math.abs(r[0] - p[0]) <= p[1] && (!shift || Math.sign(r[0] - p[0]) === shift));
      if (!nx) break; shift = Math.sign(nx[0] - p[0]); chain.push([yy, nx]);
    }
    if (chain.length < o.superMin || chain[0][1][1] < 2) continue;
    chain.forEach(([yy, r]) => used.add(yy * W + r[0]));
    const pts = chain.flatMap(([yy, r]) => Array.from({ length: r[1] }, (_, k) => [r[0] + k, yy]));
    add('super-pixel', 'info', pts, `Super-pixels: slot ${r0[2]} makes a diagonal band ${r0[1]} px wide whose two edges step in lockstep for ${chain.length} rows, so it reads as a row of chunky blocks. Vary the band's width along its length or offset one edge's steps.`, { slot: r0[2] });
  }
}

// Semi-tone pixels on the outer edge only blend with one background.
function edgeAA(slots, W, H, palette, g, o, add) {
  const soft = [], cand = new Map();
  const interior = new Set(); for (let i = 0; i < W * H; i++) if (g.depth[i] > 1) interior.add(slots[i]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, v = slots[i]; if (v === EMPTY || g.depth[i] !== 1) continue;
    if (alpha(palette[v]) < 255) { soft.push([x, y]); continue; }
    const empties = N4.filter(([dx, dy]) => g.at(x + dx, y + dy) === EMPTY).length;
    const alone = !N4.some(([dx, dy]) => g.at(x + dx, y + dy) === v);
    if (!interior.has(v) && empties >= 2 && empties <= 3 && alone && !g.dark[v]) { const c = cand.get(v) || []; c.push([x, y]); cand.set(v, c); }
  }
  if (soft.length) add('edge-aa', 'warn', soft, `${soft.length} semi-transparent pixel${soft.length === 1 ? '' : 's'} on the outer edge: they blend with whatever is behind and halo on other backgrounds. Make them solid or clear them.`);
  for (const [v, pts] of cand) if (pts.length >= 3)
    add('edge-aa', 'info', pts, `Possible outer-edge anti-aliasing: slot ${v} (${palette[v]}) appears only as lone pixels on the silhouette corners (${pts.length}), a blend that only works against one background. If the sprite moves over varied backgrounds, use the outline or fill colour there instead.`, { slot: v });
}

function backdrops(slots, W, H, palette, g, o, add) {
  for (const [name, hex] of Object.entries(BACKDROPS)) {
    const bg = oklab(hex), weak = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (g.depth[i] === 1 && dE(g.lab[slots[i]], bg) < o.backdrop) weak.push([x, y]); }
    if (g.edges >= 8 && weak.length / g.edges >= o.backdropShare)
      add('backdrop', 'warn', weak, `On a ${name} backdrop (${hex}) ${Math.round(weak.length / g.edges * 100)}% of the silhouette edge almost disappears. Darken or lighten the edge (or add an outline) so the shape reads on both neutral grey and muddy brown.`, { backdrop: hex });
  }
}

// Light direction: lightness against the outward normal, on the rings just inside the edge.
function lightDirection(slots, W, H, g, o) {
  const px = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, d = g.depth[i]; if (!d || d < g.first || d > g.first + 2) continue;
    const n = g.normal(x, y); if (n) px.push([x, y, g.L[slots[i]], n]);
  }
  if (px.length < 20 || g.figure < 40 || g.maxDepth < g.first + 1) return null; // a thin line has no form to light
  const mean = px.reduce((s, p) => s + p[2], 0) / px.length;
  let vx = 0, vy = 0, tot = 0, cx = 0, cy = 0;
  for (const [x, y, l, [nx, ny]] of px) { vx += (l - mean) * nx; vy += (l - mean) * ny; tot += Math.abs(l - mean); cx += x; cy += y; }
  if (!tot) return null;
  const m = Math.hypot(vx, vy), strength = r3(m / tot);
  if (strength < o.lightMin) return null;
  const dx = r3(vx / m), dy = r3(vy / m);
  return { dx, dy, strength, from: compass(dx, dy), at: [Math.round(cx / px.length + dx * 3), Math.round(cy / px.length + dy * 3)] };
}

// Pillow shading: dark all round the rim, lightest in the middle, no side lit more than another.
function pillow(slots, W, H, g, o, light, add) {
  if (g.figure < 60 || g.maxDepth < g.first + 2) return;
  const rim = [0, 0, 0, 0], rimN = [0, 0, 0, 0]; let deep = 0, deepN = 0, rimAll = 0, rimAllN = 0, cx = 0, cy = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, d = g.depth[i]; if (!d || d < g.first) continue;
    const l = g.L[slots[i]];
    if (d === g.first) { const n = g.normal(x, y); if (!n) continue; const q = Math.abs(n[0]) > Math.abs(n[1]) ? (n[0] > 0 ? 0 : 2) : (n[1] > 0 ? 1 : 3); rim[q] += l; rimN[q]++; rimAll += l; rimAllN++; }
    else if (d >= g.first + 2) { deep += l; deepN++; cx += x; cy += y; }
  }
  if (deepN < 8 || rimN.some(n => n < 3)) return;
  const sides = rim.map((s, q) => s / rimN[q]), gap = deep / deepN - rimAll / rimAllN, spread = Math.max(...sides) - Math.min(...sides);
  if (gap < o.pillow || spread > 0.35 * gap || (light && light.strength >= 0.35)) return;
  add('pillow', 'warn', [[Math.round(cx / deepN), Math.round(cy / deepN)]], `Pillow shading: the rim is dark on every side and the middle is lightest (by ${r3(gap)} OKLab L, sides within ${r3(spread)}), so the form has no light direction. Pick a light: lighten the side facing it right up to the edge, darken the far side, and move the brightest spot toward the light.`, { gap: r3(gap), spread: r3(spread) });
}

function ramps(slots, W, H, palette, used, g, o, add) {
  const lab = g.lab;
  // pure black
  const interior = new Set(), any = new Map();
  for (let i = 0; i < W * H; i++) { const v = slots[i]; if (v === EMPTY) continue; any.set(v, (any.get(v) || 0) + 1); if (g.depth[i] > 1) interior.add(v); }
  for (const v of used) if (/^#000000/i.test(palette[v]))
    add('pure-black', interior.has(v) ? 'warn' : 'info', firstPoints(slots, W, v), `Slot ${v} is pure #000000${interior.has(v) ? ', used inside the figure for shadow or lines' : ' (outline only)'}. Prefer a tinted dark: darken the neighbouring ramp's hue toward cool or purple (for example #1a1424) so shadows keep colour.`, { slot: v });
  // near-duplicates by OKLab distance
  for (let a = 0; a < used.length; a++) for (let b = a + 1; b < used.length; b++) {
    const i = Math.min(used[a], used[b]), j = Math.max(used[a], used[b]), e = dE(lab[i], lab[j]);
    if (e < o.deltaE) add('near-oklab', 'warn', firstPoints(slots, W, any.get(i) <= any.get(j) ? i : j), `Slots ${i} (${palette[i]}) and ${j} (${palette[j]}) differ by only ${r3(e)} in OKLab (barely visible). Merge the rarer into the other, or push them apart to a clear step.`, { slots: [i, j], deltaE: r3(e) });
  }
  // ramps: colours that touch in the image and share a hue, ordered by lightness
  const adj = new Map(), key = (a, b) => (a < b ? a + ',' + b : b + ',' + a);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = g.at(x, y); if (v === EMPTY) continue;
    for (const [dx, dy] of [[1, 0], [0, 1]]) { const u = g.at(x + dx, y + dy); if (u !== EMPTY && u !== v) adj.set(key(u, v), (adj.get(key(u, v)) || 0) + 1); } }
  const parent = new Map(used.map(v => [v, v])), find = v => (parent.get(v) === v ? v : find(parent.get(v)));
  const neutral = v => chroma(lab[v]) < 0.03;
  for (const [k, n] of adj) {
    const [a, b] = k.split(',').map(Number); if (n < 2) continue;
    if (g.dark[a] || g.dark[b]) continue; // outline colours touch everything
    if (neutral(a) !== neutral(b)) continue;
    if (!neutral(a) && hueGap(hue(lab[a]), hue(lab[b])) > 40) continue;
    parent.set(find(a), find(b));
  }
  const groups = new Map(); for (const v of used) { const r = find(v); groups.set(r, [...(groups.get(r) || []), v]); }
  // in lightness order, a neighbour that differs more in colour than in lightness is another material: split there
  const ramps = [];
  for (const gr of groups.values()) {
    gr.sort((a, b) => lab[a][0] - lab[b][0]);
    let cur = [gr[0]];
    for (let k = 1; k < gr.length; k++) { const p = lab[gr[k - 1]], q = lab[gr[k]]; if (q[0] - p[0] < 0.6 * dE(p, q)) { ramps.push(cur); cur = []; } cur.push(gr[k]); }
    ramps.push(cur);
  }
  for (const gr of ramps) {
    if (gr.length < 3) continue;
    if (!neutral(gr[0]) && gr.some(a => gr.some(b => hueGap(hue(lab[a]), hue(lab[b])) > 70))) continue; // several ramps chained, not one
    const steps = gr.slice(1).map((v, k) => lab[v][0] - lab[gr[k]][0]);
    const lo = Math.min(...steps), hi = Math.max(...steps);
    if (lo > 0.005 && hi / lo > o.rampRatio)
      add('ramp-steps', 'info', firstPoints(slots, W, gr[steps.indexOf(lo) + 1]), `Uneven ramp: slots ${gr.join(', ')} (dark to light) step ${steps.map(s => r3(s)).join(', ')} in OKLab lightness. Even the steps (about ${r3((lab[gr[gr.length - 1]][0] - lab[gr[0]][0]) / steps.length)} each) so the form turns smoothly.`, { slots: gr, steps: steps.map(r3) });
    // hue should drift one way along a ramp (cooler shadows, warmer lights), not zigzag
    if (!neutral(gr[0])) {
      const dh = gr.slice(1).map((v, k) => { let d = hue(lab[v]) - hue(lab[gr[k]]); if (d > 180) d -= 360; if (d < -180) d += 360; return d; }).filter(d => Math.abs(d) > 6);
      const flips = dh.slice(1).filter((d, k) => Math.sign(d) !== Math.sign(dh[k])).length;
      if (flips >= 2) add('ramp-hue', 'info', firstPoints(slots, W, gr[0]), `Ramp hue zigzags: slots ${gr.join(', ')} (dark to light) shift hue back and forth (${dh.map(d => Math.round(d)).join('°, ')}°). Shift hue one way along the ramp, for example cooler in the shadows and warmer in the lights.`, { slots: gr });
    }
  }
}

const firstPoints = (slots, W, v, max = 20) => { const pts = []; for (let i = 0; i < slots.length && pts.length < max; i++) if (slots[i] === v) pts.push([i % W, Math.floor(i / W)]); return pts; };

// ---------- animation checks (all frames) ----------
// frames: [{slots, duration}] flattened; layers (optional): [{name, frames: [slots]}] per layer.
function animLint(frames, W, H, palette, opts = {}, layers = []) {
  const o = { ...DEFAULTS, ...clean(opts) };
  const issues = [];
  const add = (kind, severity, points, message, extra = {}) => issues.push({ kind, severity, x: points[0]?.[0], y: points[0]?.[1], points, message, ...extra });
  const n = frames.length;
  // timing in whole 60 Hz ticks
  frames.forEach((f, i) => {
    const t = f.duration / TICK, k = Math.max(1, Math.round(t));
    if (Math.abs(f.duration - k * TICK) > o.ms) {
      const lo = Math.max(1, Math.floor(t)), hi = Math.ceil(t);
      add('ticks', 'warn', [], `Frame ${i} lasts ${f.duration} ms, ${r3(t)} ticks at 60 Hz, so it stutters. Use ${Math.round(k * TICK)} ms (${k} ticks)${lo !== hi ? `; the choices either side are ${Math.round(lo * TICK)} ms (${lo}) and ${Math.round(hi * TICK)} ms (${hi})` : ''}.`, { frame: i, ms: f.duration, suggest: Math.round(k * TICK), ticks: k });
    }
  });
  // duplicate consecutive frames
  for (let i = 1; i < n; i++) if (same(frames[i].slots, frames[i - 1].slots)) {
    const sum = frames[i].duration + frames[i - 1].duration, k = Math.max(1, Math.round(sum / TICK));
    add('dup-frame', 'info', [], `Frame ${i} is identical to frame ${i - 1}. Hold the pose with a longer duration instead: delete frame ${i} and give frame ${i - 1} ${Math.round(k * TICK)} ms (${k} ticks).`, { frame: i, of: i - 1, suggest: Math.round(k * TICK) });
  }
  // ground line: the lowest row with a few body pixels
  const ground = frames.map(f => { for (let y = H - 1; y >= 0; y--) { let c = 0; for (let x = 0; x < W; x++) if (f.slots[y * W + x] !== EMPTY) c++; if (c >= o.ground) return y; } return null; });
  const seen = ground.filter(y => y !== null);
  if (seen.length > 1) {
    const counts = new Map(); seen.forEach(y => counts.set(y, (counts.get(y) || 0) + 1));
    const mode = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    ground.forEach((y, i) => { if (y !== null && y !== mode) add('ground-swim', 'info', [[0, y]], `Frame ${i}: the ground line (lowest row with ${o.ground}+ body pixels) is row ${y}, ${Math.abs(y - mode)} px ${y < mode ? 'above' : 'below'} the usual row ${mode}. Fine for a jump or a lifted foot; on a walk or idle the planted foot should stay on row ${mode}.`, { frame: i, row: y, usual: mode }); });
  }
  // pixel flashing: a pixel that appears, vanishes or changes colour for exactly one frame
  if (n >= 3) for (let i = 0; i < n; i++) {
    const a = frames[(i - 1 + n) % n].slots, b = frames[i].slots, c = frames[(i + 1) % n].slots;
    const flash = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) if ((a[p] === EMPTY) === (c[p] === EMPTY) && (b[p] === EMPTY) !== (a[p] === EMPTY)) flash[p] = 1; // appears or vanishes; a one-frame colour change is sub-pixel animation
    const lone = [];
    // explained by motion: this frame matches the neighbour shifted one pixel, at the pixel and around it
    const px = (s, x, y) => (x < 0 || y < 0 || x >= W || y >= H ? EMPTY : s[y * W + x]);
    // or the colour sits next door in one frame at a pixel that lacks it in the other: it slid over
    const moved = (from, to, x, y, col) => D8.some(([dx, dy]) => px(from, x + dx, y + dy) === col && px(to, x + dx, y + dy) !== col);
    const shifted = (nb, cur, x, y) => D8.some(([dx, dy]) => {
      if (px(cur, x, y) !== px(nb, x + dx, y + dy)) return false;
      let ok = 0, all = 0;
      for (let v = y - 2; v <= y + 2; v++) for (let u = x - 2; u <= x + 2; u++) { if (u < 0 || v < 0 || u >= W || v >= H) continue; all++; if (px(cur, u, v) === px(nb, u + dx, v + dy)) ok++; }
      return ok >= 0.9 * all;
    });
    for (let p = 0; p < W * H; p++) {
      if (!flash[p]) continue; const x = p % W, y = (p - x) / W;
      if (D8.some(([dx, dy]) => { const u = x + dx, v = y + dy; return u >= 0 && v >= 0 && u < W && v < H && flash[v * W + u]; })) continue; // part of a shape changing
      // explained by motion: a pop whose colour sits next door in a neighbouring frame, or a gap whose colour moved next door in this one
      // a pixel in a moving area (a pose change, squash and stretch) is part of the motion
      let busy = 0;
      for (let v = y - 2; v <= y + 2; v++) for (let u = x - 2; u <= x + 2; u++) if ((u !== x || v !== y) && u >= 0 && v >= 0 && u < W && v < H && (b[v * W + u] !== a[v * W + u] || b[v * W + u] !== c[v * W + u])) busy++;
      if (busy > 1) continue;
      if (shifted(a, b, x, y) || shifted(c, b, x, y)) continue;
      if (b[p] !== EMPTY ? moved(a, b, x, y, b[p]) || moved(c, b, x, y, b[p]) : moved(b, a, x, y, a[p]) || moved(b, c, x, y, a[p])) continue;
      lone.push([x, y]);
    }
    if (lone.length) add('flash', 'warn', lone, `Frame ${i}: ${lone.length} pixel${lone.length === 1 ? '' : 's'} pop for this one frame only (the frames either side agree). Single-pixel pops read as flicker: keep them in the neighbouring frames too, or drop them here.`, { frame: i });
  }
  // light direction per frame and per layer, against the majority
  const lightOf = s => lightDirection(s, W, H, geometry(s, W, H, palette, o), o);
  const views = frames.map((f, i) => ({ label: `frame ${i}`, frame: i, l: lightOf(f.slots) }));
  for (const L of layers) L.frames.forEach((s, i) => { if (s.some(v => v !== EMPTY)) views.push({ label: `layer "${L.name}", frame ${i}`, frame: i, layer: L.name, l: lightOf(s) }); });
  const lit = views.filter(v => v.l);
  if (lit.length >= 2) {
    let mx = 0, my = 0; lit.forEach(v => { mx += v.l.dx * v.l.strength; my += v.l.dy * v.l.strength; });
    const m = Math.hypot(mx, my);
    if (m) { mx /= m; my /= m;
      for (const v of lit) if (v.l.dx * mx + v.l.dy * my < -0.3)
        add('light-flip', 'warn', [v.l.at], `${v.label[0].toUpperCase() + v.label.slice(1)} is lit from the ${v.l.from}, but most of the sprite is lit from the ${compass(mx, my)}. Re-shade it (a flipped frame carries its lighting with it).`, { frame: v.frame, layer: v.layer, from: v.l.from, majority: compass(mx, my) });
    }
  }
  return summarise(issues, { ground, light: views.map(v => ({ view: v.label, from: v.l?.from ?? null, strength: v.l?.strength ?? 0 })) });
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function summarise(issues, extra) {
  const counts = issues.reduce((m, i) => ((m[i.kind] = (m[i.kind] || 0) + 1), m), {});
  for (const i of issues) if (i.points && i.points.length > 200) i.points = i.points.slice(0, 200);
  return { issues, counts, ...extra };
}
const clean = opts => Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined && !Number.isNaN(v)));

// Options from a query string: any DEFAULTS key given as a number. `checks` filters by kind.
function optionsFrom(params) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (params.has(k)) out[k] = Number(params.get(k));
  return out;
}
const KINDS = ['jaggy', 'banding', 'super-pixel', 'pillow', 'edge-aa', 'pure-black', 'near-oklab', 'ramp-steps', 'ramp-hue', 'backdrop',
  'ticks', 'dup-frame', 'ground-swim', 'flash', 'light-flip'];
// Join check.js's lint with these checks: drop OKLab near pairs check.js already reported, then
// keep only the kinds named in `checks` (comma-separated; empty keeps all).
function merge(base, extra, checks) {
  const nearPairs = new Set(base.issues.filter(i => i.kind === 'near').map(i => i.slots.join(',')));
  const keep = i => !(i.kind === 'near-oklab' && nearPairs.has(i.slots.join(',')));
  const want = checks ? new Set(String(checks).split(',').map(s => s.trim()).filter(Boolean)) : null;
  const issues = [...base.issues, ...extra.issues.filter(keep)].filter(i => !want || want.has(i.kind));
  const counts = issues.reduce((m, i) => ((m[i.kind] = (m[i.kind] || 0) + 1), m), {});
  if (base.counts.speck !== undefined && (!want || want.has('speck'))) counts.speck = base.counts.speck;
  const { issues: _a, counts: _b, ...rest } = extra;
  return { ...base, ...rest, issues, counts };
}

// The anim-lint report for a Tandem sprite: every frame flattened, plus each visible layer on its
// own for the light check. `lintOf` (optional) replaces `frames` with each frame's static lint.
function animReport(doc, composite, opts, checks, lintOf) {
  const frames = doc.frames.map(f => ({ slots: composite(doc, f), duration: f.duration }));
  const layers = doc.layers.filter(l => l.visible && !l.draft);
  const perLayer = layers.length > 1 ? layers.map(l => ({ name: l.name, frames: doc.frames.map(f => composite(doc, f, { only: l })) })) : [];
  const r = animLint(frames, doc.width, doc.height, doc.palette, opts, perLayer);
  const want = checks ? new Set(String(checks).split(',').map(s => s.trim()).filter(Boolean)) : null;
  if (want) { r.issues = r.issues.filter(i => want.has(i.kind)); r.counts = r.issues.reduce((m, i) => ((m[i.kind] = (m[i.kind] || 0) + 1), m), {}); }
  const out = { frames: doc.frames.length, durations: doc.frames.map(f => f.duration), ...r };
  if (lintOf) out.frames = frames.map((f, i) => ({ frame: i, ...lintOf(f.slots) }));
  return out;
}

module.exports = { lint, animLint, animReport, merge, optionsFrom, oklab, DEFAULTS, KINDS };
