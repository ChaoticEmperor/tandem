// Engine-ready export: sprite-sheet layout with padding and extrusion, Aseprite-style sheet data
// with ticks and loop, a Godot 4 SpriteFrames resource, and an integer-scaled share preview.
// Pure functions over plain data; the server supplies the frames' RGBA pixels and encodes PNGs.

const TICK_HZ = 60;
const LOOPS = ['loop', 'pingpong', 'once'];

function bad(message) { const e = new Error(message); e.status = 400; return e; }

// A whole-number query parameter. Pixel art scales by whole multiples only, so "1.5" is refused
// rather than floored: a silent floor would hand back a different size than the one asked for.
function intParam(url, name, { min, max, def }) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return def;
  if (!/^\d+$/.test(raw.trim())) throw bad(`${name} must be a whole number from ${min} to ${max} (got "${raw}"). Pixel art only scales by whole multiples.`);
  const v = Number(raw);
  if (v < min || v > max) throw bad(`${name} must be a whole number from ${min} to ${max} (got ${v}).`);
  return v;
}

// Frame time in 60 Hz display ticks. A frame set in ticks keeps them; one set in ms reports its
// tick count only when the ms land on a whole tick (100 ms = 6), else null.
function ticksOf(frame) {
  if (Number.isInteger(frame.ticks)) return frame.ticks;
  const t = (frame.duration * TICK_HZ) / 1000;
  return Math.abs(t - Math.round(t)) < 0.05 ? Math.round(t) : null;
}
const msOfTicks = t => Math.round((t * 1000) / TICK_HZ);

// How a sprite plays. Set explicitly, or guessed from its name by the animation rule:
// attack, hurt and death play once and hold the last frame; everything else loops.
const ONCE_WORDS = /\b(attack|atk|hit|hurt|damage|death|die|dying|dead|ko|jump|land|cast|shoot|fire|slash|swing|spawn|open|close)\b/i;
function loopOf(doc) {
  if (LOOPS.includes(doc.loop)) return { loop: doc.loop, loopSource: 'set' };
  return { loop: ONCE_WORDS.test(String(doc.name).replace(/[_-]+/g, ' ')) ? 'once' : 'loop', loopSource: 'guessed from the name' };
}
// A warning when a loop mode goes against the rule (walks never ping-pong; one-shots hold).
function loopWarning(name, loop) {
  const n = String(name).replace(/[_-]+/g, ' ');
  if (loop === 'pingpong' && /\b(walk|run|jog|sprint)\b/i.test(n)) return 'Walk and run cycles loop; ping-pong makes the legs step backwards. Use "loop".';
  if (loop !== 'once' && /\b(attack|hurt|death|die)\b/i.test(n)) return 'Attack, hurt and death are one-shots that hold their last frame. Use "once".';
  return null;
}
// Frame indices in play order for one cycle: pingpong goes there and back without repeating the ends.
function playOrder(count, loop) {
  const fwd = Array.from({ length: count }, (_, i) => i);
  return loop === 'pingpong' && count > 2 ? fwd.concat(fwd.slice(1, -1).reverse()) : fwd;
}

// Sheet layout. Each cell is the frame at `scale`, surrounded by `extrude` pixels that repeat its
// own border pixels outward, with `pad` empty pixels between cells and around the sheet edge.
function sheetOptions(url, frameCount) {
  return {
    scale: intParam(url, 'scale', { min: 1, max: 64, def: 1 }),
    columns: intParam(url, 'columns', { min: 1, max: Math.max(1, frameCount), def: frameCount }),
    pad: intParam(url, 'pad', { min: 0, max: 64, def: 0 }),
    extrude: intParam(url, 'extrude', { min: 0, max: 8, def: 0 }),
  };
}
function sheetLayout(width, height, count, { scale = 1, columns = count, pad = 0, extrude = 0 } = {}) {
  columns = Math.max(1, Math.min(count, columns));
  const rows = Math.ceil(count / columns), fw = width * scale, fh = height * scale;
  const cw = fw + 2 * extrude, ch = fh + 2 * extrude; // a cell including its extrusion
  const W = pad + columns * (cw + pad), H = pad + rows * (ch + pad);
  // the frame's own pixels inside cell i (the rect an engine should sample)
  const rect = i => ({ x: pad + (i % columns) * (cw + pad) + extrude, y: pad + Math.floor(i / columns) * (ch + pad) + extrude, w: fw, h: fh });
  return { scale, columns, rows, pad, extrude, fw, fh, cw, ch, W, H, rect, width, height, count };
}
// getPixel for encodePng: frames are RGBA arrays of width x height. Extrusion clamps the sample to
// the frame's edge, so the ring around each cell repeats the border pixels.
function sheetPixel(L, frames) {
  return (x, y, raw, o) => {
    const sx = x - L.pad, sy = y - L.pad;
    if (sx < 0 || sy < 0) return;
    const col = Math.floor(sx / (L.cw + L.pad)), row = Math.floor(sy / (L.ch + L.pad));
    const cx = sx - col * (L.cw + L.pad), cy = sy - row * (L.ch + L.pad);
    if (cx >= L.cw || cy >= L.ch || col >= L.columns) return; // padding
    const fi = row * L.columns + col;
    if (fi >= frames.length) return;
    const ix = Math.max(0, Math.min(L.fw - 1, cx - L.extrude)), iy = Math.max(0, Math.min(L.fh - 1, cy - L.extrude));
    const lx = Math.floor(ix / L.scale), ly = Math.floor(iy / L.scale), i = (ly * L.width + lx) * 4, px = frames[fi];
    if (px[i + 3]) { raw[o] = px[i]; raw[o + 1] = px[i + 1]; raw[o + 2] = px[i + 2]; raw[o + 3] = px[i + 3]; }
  };
}

// Aseprite-style JSON (frames + meta), with the cell rect inside the extrusion, ticks, and loop as
// a frame tag (direction forward / pingpong; once = repeat "1").
function sheetData(doc, L, image) {
  const { loop, loopSource } = loopOf(doc);
  const frames = doc.frames.map((f, i) => ({
    filename: `${doc.id} ${i}`, frame: L.rect(i), rotated: false, trimmed: false,
    spriteSourceSize: { x: 0, y: 0, w: L.fw, h: L.fh }, sourceSize: { w: doc.width, h: doc.height },
    duration: f.duration, ticks: ticksOf(f),
  }));
  const untimed = frames.filter(f => f.ticks === null).length;
  return {
    frames,
    meta: {
      app: 'tandem', image: image || `${doc.id}-sheet.png`, size: { w: L.W, h: L.H }, scale: String(L.scale), format: 'RGBA8888',
      pad: L.pad, extrude: L.extrude, tickHz: TICK_HZ, loop, loopSource,
      frameTags: [{ name: doc.name, from: 0, to: doc.frames.length - 1, direction: loop === 'pingpong' ? 'pingpong' : 'forward', ...(loop === 'once' ? { repeat: '1' } : {}) }],
      layers: doc.layers.filter(l => !l.draft).map(l => ({ name: l.name, opacity: Math.round((l.opacity ?? 1) * 255), visible: l.visible })),
      palette: doc.palette,
      ...(untimed ? { timing: `${untimed} frame${untimed === 1 ? '' : 's'} not on a whole 60 Hz tick; set ticks (4 = 15 fps, 5 = 12 fps, 6 = 10 fps) so playback does not stutter.` } : {}),
    },
  };
}

// Godot 4 SpriteFrames (.tres). speed = 60 (ticks per second) and each frame's duration = its
// ticks, so Godot plays exactly the authored timing. Ping-pong is spelled out as frames (Godot has no
// such mode); once = loop false, which stops on, and holds, the last frame. Each region is the cell
// inside its extrusion, with filter_clip on so sampling never leaves it.
function godotTres(doc, L, texturePath) {
  const { loop } = loopOf(doc);
  const order = playOrder(doc.frames.length, loop);
  const n = doc.frames.length;
  const lines = [`[gd_resource type="SpriteFrames" load_steps=${n + 2} format=3]`, '',
    `[ext_resource type="Texture2D" path="${texturePath}" id="1_sheet"]`, ''];
  doc.frames.forEach((f, i) => {
    const r = L.rect(i);
    lines.push(`[sub_resource type="AtlasTexture" id="AtlasTexture_${i}"]`, 'atlas = ExtResource("1_sheet")',
      `region = Rect2(${r.x}, ${r.y}, ${r.w}, ${r.h})`, 'filter_clip = true', '');
  });
  const frameList = order.map(i => {
    const f = doc.frames[i], t = ticksOf(f) ?? Math.round((f.duration * TICK_HZ) / 10) / 100;
    return `{\n"duration": ${Number.isInteger(t) ? t.toFixed(1) : t},\n"texture": SubResource("AtlasTexture_${i}")\n}`;
  });
  const anim = String(doc.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'default';
  lines.push('[resource]', 'animations = [{', `"frames": [${frameList.join(', ')}],`, `"loop": ${loop !== 'once'},`,
    `"name": &"${anim}",`, `"speed": ${TICK_HZ}.0`, '}]', '');
  return lines.join('\n');
}

const GODOT_README = `Godot 4 import (Tandem export)

1. Copy the sheet PNG and the .tres into your project (same folder, so the texture path resolves;
   or edit the ext_resource path at the top of the .tres).
2. Project Settings > Rendering > Textures > Canvas Textures > Default Texture Filter = Nearest.
   (Or set Texture > Filter = Nearest on the AnimatedSprite2D.)
3. Select the PNG, Import dock: Mipmaps > Generate OFF, Compress > Mode Lossless, then Reimport.
   Mipmaps average across cells and blur or bleed when zoomed out.
4. Add an AnimatedSprite2D, set Sprite Frames to the .tres. Speed is 60 (ticks per second) and each
   frame's duration is its ticks, so the authored timing plays exactly.
5. Every region already has Filter Clip on, and the sheet is extruded (border pixels repeated
   outward), so a fractional camera position cannot pull in a neighbouring cell or a dark fringe.
6. For a crisp low-res look: Display > Window > Stretch Mode = viewport with Scale Mode = integer, or
   canvas_items when mixing smooth cameras or shaders with pixel art.
`;

// Integer scale for a share preview: the smallest whole multiple that makes both sides at least
// `min` px (default 512), so social sites re-encode a big crisp image, not a blurry small one.
function previewScale(width, height, min = 512) {
  return Math.max(1, Math.min(64, Math.ceil(min / Math.min(width, height)), Math.floor(8192 / Math.max(width, height))));
}

module.exports = { TICK_HZ, LOOPS, intParam, ticksOf, msOfTicks, loopOf, loopWarning, playOrder, sheetOptions, sheetLayout, sheetPixel, sheetData, godotTres, GODOT_README, previewScale };
