// Colour maths for palettes: sRGB <-> OKLab <-> OKLCH, gamut clamping by chroma, perceptual ramps,
// a palette audit, and ordered (Bayer) dithering. No dependencies; the server and tests share it.
//
// Why OKLCH: HSL lightness is not perceptual (yellow at L 50% looks far brighter than blue at L 50%),
// so equal HSL steps give uneven contrast. OKLab's L is close to perceived lightness, so a ramp with
// even L steps reads as even in greyscale whatever its hue. (Björn Ottosson, "A perceptual colour
// space for image processing", 2020: the matrices below are his.)

const clamp01 = v => Math.max(0, Math.min(1, v));
const toLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = c => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function hexToRgb(hex) {
  const h = String(hex).replace('#', '');
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
}
const rgbToHex = rgb => '#' + rgb.map(v => Math.round(clamp01(v / 255) * 255).toString(16).padStart(2, '0')).join('');

// linear sRGB (0..1) -> OKLab
function linearToOklab([r, g, b]) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}
// OKLab -> linear sRGB (may fall outside 0..1: out of gamut)
function oklabToLinear([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
}
const hexToOklab = hex => linearToOklab(hexToRgb(hex).map(v => toLinear(v / 255)));
function oklabToOklch([L, a, b]) {
  const C = Math.hypot(a, b);
  return [L, C, C < 1e-6 ? 0 : (Math.atan2(b, a) * 180 / Math.PI + 360) % 360];
}
const oklchToOklab = ([L, C, h]) => [L, C * Math.cos(h * Math.PI / 180), C * Math.sin(h * Math.PI / 180)];
const hexToOklch = hex => oklabToOklch(hexToOklab(hex));

const EPS = 1e-5;
const inGamut = lin => lin.every(v => v >= -EPS && v <= 1 + EPS);
// OKLCH -> hex. Out-of-gamut colours keep their lightness and hue and lose chroma until they fit
// (binary search), instead of clipping channels, which shifts hue and lightness unpredictably.
function oklchToHex(L, C, h) {
  L = clamp01(L);
  let lin = oklabToLinear(oklchToOklab([L, C, h]));
  if (!inGamut(lin)) {
    let lo = 0, hi = C;
    for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (inGamut(oklabToLinear(oklchToOklab([L, mid, h])))) lo = mid; else hi = mid; }
    lin = oklabToLinear(oklchToOklab([L, lo, h]));
  }
  return rgbToHex(lin.map(v => toGamma(clamp01(v)) * 255));
}
const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
const describe = hex => { const [L, C, h] = hexToOklch(hex); return { hex, L: round(L), C: round(C), h: Math.round(h) }; };

// Turn hue h toward target by at most amt degrees, along the short way round, never past it.
function towards(h, target, amt) {
  const d = ((target - h + 540) % 360) - 180;
  return (h + Math.sign(d) * Math.min(Math.abs(d), amt) + 360) % 360;
}
const COOL = 265; // OKLCH hue of a clear blue: where shadows lean
const WARM = 80;  // OKLCH hue between orange and yellow: where highlights lean

// A ramp of `steps` colours, dark to light, with even OKLab L steps.
//   lightness [lo, hi]: the darkest and lightest L (0..1, or 0..100). The base supplies hue and chroma.
//   Without it the base itself is one of the steps (exactly), and the others sit `step` apart
//   (default: at most 0.15, narrowed so the ramp stays within L 0.12..0.97).
//   hueShift: degrees the ends turn, shadows toward blue and highlights toward yellow-orange.
//   chroma: "taper" (default; darks lose a little chroma, highlights more) or "flat".
function ramp(base, { steps = 5, lightness, step, hueShift = 0, chroma = 'taper' } = {}) {
  if (!Number.isInteger(steps) || steps < 2 || steps > 16) throw bad('steps is a whole number from 2 to 16.');
  if (chroma !== 'taper' && chroma !== 'flat') throw bad('chroma is "taper" or "flat".');
  const shift = Number(hueShift) || 0;
  if (Math.abs(shift) > 180) throw bad('hueShift is in degrees, from -180 to 180.');
  const [bL, bC, bh] = hexToOklch(base);
  let Ls, k, exact;
  if (lightness !== undefined) {
    if (!Array.isArray(lightness) || lightness.length !== 2 || !lightness.every(Number.isFinite)) throw bad('lightness is [darkest, lightest], each 0..1 (or 0..100).');
    let [lo, hi] = lightness.map(v => (Math.max(...lightness) > 1 ? v / 100 : v));
    if (lo > hi) [lo, hi] = [hi, lo];
    if (lo < 0 || hi > 1) throw bad('lightness values run from 0 to 1 (or 0 to 100).');
    Ls = Array.from({ length: steps }, (_, i) => lo + (i * (hi - lo)) / (steps - 1));
    k = Ls.reduce((best, L, i) => (Math.abs(L - bL) < Math.abs(Ls[best] - bL) ? i : best), 0);
    exact = false;
  } else {
    const LO = 0.12, HI = 0.97;
    let d = step !== undefined ? Number(step) : Math.min(0.15, (HI - LO) / (steps - 1));
    if (!(d > 0 && d <= 0.5)) throw bad('step is the L distance between neighbours, above 0 and at most 0.5.');
    k = Math.max(0, Math.min(steps - 1, Math.round((bL - LO) / ((HI - LO) / (steps - 1)))));
    if (k > 0) d = Math.min(d, Math.max(0.01, (bL - LO) / k));
    if (k < steps - 1) d = Math.min(d, Math.max(0.01, (HI - bL) / (steps - 1 - k)));
    Ls = Array.from({ length: steps }, (_, i) => bL + (i - k) * d);
    exact = true;
  }
  const reach = Math.max(k, steps - 1 - k) || 1;
  const colors = Ls.map((L, i) => {
    if (exact && i === k) return base.slice(0, 7);
    const t = (i - k) / reach; // -1 darkest .. 0 base .. 1 lightest
    let C = bC * (chroma === 'flat' ? 1 : t < 0 ? 1 - 0.3 * -t : 1 - 0.55 * t);
    let h = bh;
    if (shift) {
      h = towards(bh, t < 0 ? COOL : WARM, Math.abs(t * shift));
      if (bC < 0.02) { h = t < 0 ? COOL : WARM; C = Math.max(C, 0.025 * Math.abs(t)); } // tint a grey's ends rather than leave them flat
    }
    return oklchToHex(L, C, h);
  });
  return { colors, baseIndex: k, exactBase: exact, steps: colors.map(describe), dL: round(Ls.length > 1 ? Ls[1] - Ls[0] : 0) };
}

// Are a ramp's L steps even? Steps all go the same way and the biggest is at most 1.5x the smallest.
function rampReport(palette, slots) {
  const info = slots.map(s => describe(palette[s]));
  const dLs = info.slice(1).map((c, i) => round(c.L - info[i].L));
  const up = dLs.every(d => d > 0), down = dLs.every(d => d < 0);
  const mags = dLs.map(Math.abs), max = Math.max(...mags), min = Math.min(...mags);
  const even = (up || down) && min > 0 && max / min <= 1.5;
  const out = { slots, hexes: info.map(c => c.hex), L: info.map(c => c.L), steps: dLs, even };
  // Where each colour would sit on an even ramp between the two ends, keeping its hue and chroma
  const first = info[0].L, last = info[info.length - 1].L;
  const fixes = [];
  info.forEach((c, i) => {
    if (i === 0 || i === info.length - 1) return;
    const want = first + (i * (last - first)) / (info.length - 1);
    if (Math.abs(want - c.L) > 0.02) fixes.push({ slot: slots[i], from: c.hex, to: oklchToHex(want, hexToOklch(c.hex)[1], hexToOklch(c.hex)[2]), L: round(want) });
  });
  if (!(up || down)) out.note = 'Lightness does not move one way along this ramp; reorder it dark to light.';
  else if (!even) out.note = `Uneven steps (${mags.map(m => m.toFixed(2)).join(', ')}): the eye reads the big jump as an edge.`;
  if (fixes.length && !even) out.fixes = fixes;
  out.hueShift = Math.round(((info[info.length - 1].h - info[0].h + 540) % 360) - 180) * (down ? -1 : 1); // light end's hue minus dark end's
  return out;
}

// Find ramps in palette order: runs of 3 or more neighbouring slots whose lightness moves one way
// and whose hue stays within 45 degrees (greys join any low-chroma run).
function findRamps(palette) {
  const lch = palette.map(hexToOklch), runs = [];
  const related = (p, q) => {
    const greyP = p[1] < 0.03, greyQ = q[1] < 0.03;
    if (greyP && greyQ) return true;
    if (greyP || greyQ) return Math.min(p[1], q[1]) < 0.03 && Math.max(p[1], q[1]) < 0.07;
    return Math.abs(((q[2] - p[2] + 540) % 360) - 180) <= 45;
  };
  let run = [0], dir = 0;
  for (let i = 1; i <= palette.length; i++) {
    const p = lch[i - 1], q = lch[i];
    const d = q ? Math.sign(Math.round((q[0] - p[0]) * 100)) : 0;
    if (q && d !== 0 && related(p, q) && (dir === 0 || d === dir)) { run.push(i); dir = d; continue; }
    if (run.length >= 3) runs.push(run);
    // the last colour of a broken run may start the next one
    run = q && d !== 0 && related(p, q) ? [i - 1, i] : [i];
    dir = run.length === 2 ? d : 0;
  }
  return runs;
}

// Every palette colour in OKLCH, and each ramp's evenness. ramps: [[slot, ...], ...] to name them
// yourself; otherwise they are found in palette order.
function audit(palette, ramps) {
  for (const r of ramps || []) for (const s of r) if (!Number.isInteger(s) || s < 0 || s >= palette.length) throw bad(`Palette slot ${s} does not exist.`);
  const found = ramps && ramps.length ? ramps : findRamps(palette);
  const reports = found.filter(r => r.length >= 2).map(r => rampReport(palette, r));
  return {
    colours: palette.map((h, slot) => ({ slot, ...describe(h) })),
    ramps: reports,
    source: ramps && ramps.length ? 'given' : 'found in palette order',
    uneven: reports.filter(r => !r.even).length,
  };
}

// ---------- ordered dithering ----------
// Bayer index matrix of size n (2, 4 or 8): thresholds 0..n²-1 spread so every level is as even a
// pattern as possible. A pixel takes the second colour when its threshold is below the level.
function bayer(n) {
  let m = [[0]];
  while (m.length < n) {
    const s = m.length, next = Array.from({ length: s * 2 }, () => new Array(s * 2));
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const v = 4 * m[y][x];
      next[y][x] = v; next[y][x + s] = v + 2; next[y + s][x] = v + 3; next[y + s][x + s] = v + 1;
    }
    m = next;
  }
  return m;
}
const MATRICES = { 2: bayer(2), 4: bayer(4), 8: bayer(8) };
function matrix(n = 4) {
  const m = MATRICES[n];
  if (!m) throw bad('matrix is 2, 4 or 8 (a Bayer pattern of that size).');
  return m;
}
// true when (x, y) takes the second colour at `level` (0 = none of it, n² = all of it)
const ditherOn = (m, x, y, level) => m[((y % m.length) + m.length) % m.length][((x % m.length) + m.length) % m.length] < level;

function bad(message) { const e = new Error(message); e.status = 400; return e; }

module.exports = { hexToRgb, rgbToHex, hexToOklab, hexToOklch, oklchToHex, oklabToLinear, linearToOklab, describe, ramp, audit, findRamps, rampReport, bayer, matrix, ditherOn };
