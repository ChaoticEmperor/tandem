#!/usr/bin/env node
// Tandem MCP server: gives an agent Tandem as typed tools over stdio (JSON-RPC 2.0, one message
// per line). It talks to a running Tandem server (TANDEM_URL, default http://localhost:7480).
// Edits are signed with the "author" argument, else TANDEM_AUTHOR, else "agent".
const fs = require('fs');
const path = require('path');

const BASE = (process.env.TANDEM_URL || 'http://localhost:7480').replace(/\/$/, '');
const AUTHOR = process.env.TANDEM_AUTHOR || 'agent';
const TOKEN_H = process.env.TANDEM_TOKEN ? { 'x-tandem-token': process.env.TANDEM_TOKEN } : {};

// ---------- the HTTP API ----------
async function http(method, route, body, raw) {
  let r;
  try {
    r = await fetch(BASE + route, method === 'GET' ? { headers: TOKEN_H } : { method, headers: { 'content-type': 'application/json', ...TOKEN_H }, body: JSON.stringify(body || {}) });
  } catch {
    throw new Error(`Tandem is not running at ${BASE}. Start it with: cd ~/PersonalProjects/tandem && npm start`);
  }
  if (raw) { if (!r.ok) throw new Error(`${r.status} ${await r.text()}`); return Buffer.from(await r.arrayBuffer()); }
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = text; }
  if (!r.ok) throw new Error((j && j.error) || `${r.status} ${text}`);
  return j;
}
const D = (sprite, route) => `/api/d/${encodeURIComponent(sprite)}/${route}`;
const q = o => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== false) p.set(k, v === true ? '' : String(v)); const s = p.toString(); return s ? '?' + s : ''; };
const who = a => ({ author: a.author || AUTHOR });
const target = a => ({ ...(a.layer !== undefined ? { layer: a.layer } : {}), ...(a.frame !== undefined ? { frame: a.frame } : {}), ...(a.draft ? { draft: true } : {}), ...(a.onlyOver !== undefined && a.onlyOver !== null ? { onlyOver: a.onlyOver } : {}), ...(a.mask ? { mask: a.mask } : {}) });
const text = t => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 1) }] });
const image = buf => ({ content: [{ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' }] });

// ---------- tools ----------
const S = { type: 'string' }, N = { type: 'integer' }, B = { type: 'boolean' };
const sprite = { sprite: { type: 'string', description: 'Sprite id (from tandem_list_sprites)' } };
const where = {
  layer: { type: ['integer', 'string'], description: 'Layer index (0 = bottom), id or name. Default: the top layer.' },
  frame: { type: 'integer', description: 'Frame index from 0. Default 0.' },
  draft: { type: 'boolean', description: 'Paint into your own draft layer, which the person accepts or rejects.' },
  onlyOver: { type: ['string', 'integer'], description: 'Change only pixels of the target layer that have this colour now: a palette slot, a #hex in the palette, or "empty".' },
  author: { type: 'string', description: 'Your name, shown to the person. Default from TANDEM_AUTHOR.' },
  mask: { type: 'array', items: { type: ['array', 'object'] }, description: 'Clip the paint to these pixels, as a selection does: [x, y] pixels, [x, y, w, h] rects or {x, y, w, h}. A fill stays inside it.' },
};
const cellArgs = {
  cell: { type: 'string', description: 'Frame size of a reference sheet as WxH (e.g. 24x24), to measure one cell of it' },
  index: { type: 'integer', description: 'Which cell, from 0, left to right then down' },
  crop: { type: 'string', description: 'Measure only this part of the reference, as x,y,w,h (at 1x); cell and index then count inside it' },
};
const colour = { type: ['string', 'integer', 'null'], description: '#rgb, #rrggbb, #rrggbbaa, a palette slot number, or null to clear' };
const project = { type: ['string', 'null'], description: 'A project id or name; "unsorted" (or null) for no project' };
const listOf = v => (v === undefined || v === null ? [] : [].concat(v));

const TOOLS = [
  { name: 'tandem_list_sprites', description: 'List the sprites: id, name, size, colours, layers, frames, project (null = Unsorted). Pass project to list one project (or "unsorted").', inputSchema: { type: 'object', properties: { project } },
    run: async a => text(await http('GET', '/api/docs' + q({ project: a.project === null ? 'unsorted' : a.project }))) },
  { name: 'tandem_create_sprite', description: 'Make a new sprite, in a project if you give one (make sprites for a piece of work in its project). Returns its id.', inputSchema: { type: 'object', required: ['name', 'width', 'height'],
      properties: { name: S, width: N, height: N, palette: { type: 'array', items: S, description: 'Optional starting palette (hex colours)' }, project } },
    run: async a => text(await http('POST', '/api/docs', { name: a.name, width: a.width, height: a.height, palette: a.palette, project: a.project })) },
  { name: 'tandem_projects', description: 'Projects group sprites and tile maps; each sprite or map is in at most one (none = Unsorted), and ids never change when one moves. Actions: list (each project with its sprite and map counts, plus Unsorted); create {name}; rename {project, name}; reorder {project, to} (an index from 0); delete {project} (the project only: its sprites and maps become Unsorted, nothing is deleted; ask the person first); move {to, sprites?: [ids], maps?: [ids]} (to: a project, or "unsorted"; all move or none if an id is unknown).',
    inputSchema: { type: 'object', required: ['action'], properties: { action: { enum: ['list', 'create', 'rename', 'reorder', 'delete', 'move'] }, project: S, name: S, to: { type: ['string', 'integer', 'null'], description: 'reorder: the new index; move: the project to move into ("unsorted" or null for none)' },
      sprites: { type: 'array', items: S }, maps: { type: 'array', items: S }, author: S } },
    run: async a => {
      const need = k => { if (a[k] === undefined || a[k] === '') throw new Error(`${a.action} needs ${k}.`); };
      switch (a.action) {
        case 'list': return text(await http('GET', '/api/projects'));
        case 'create': need('name'); return text(await http('POST', '/api/projects', { name: a.name, ...who(a) }));
        case 'rename': need('project'); need('name'); return text(await http('POST', '/api/projects/rename', { id: a.project, name: a.name, ...who(a) }));
        case 'reorder': need('project'); need('to'); return text(await http('POST', '/api/projects/reorder', { id: a.project, to: Number(a.to), ...who(a) }));
        case 'delete': need('project'); return text(await http('POST', '/api/projects/delete', { id: a.project, ...who(a) }));
        case 'move': {
          if (a.to === undefined) throw new Error('move needs to: a project, or "unsorted".');
          return text(await http('POST', '/api/projects/move', { project: a.to, sprites: listOf(a.sprites), maps: listOf(a.maps), ...who(a) }));
        }
        default: throw new Error(`No action ${a.action}.`);
      }
    } },
  { name: 'tandem_read', description: 'Read a sprite as text: its palette as letter=#hex lines, then rows of those letters with rulers. Start here before painting. The same letters can be sent back to tandem_paint_rows without a legend.',
    inputSchema: { type: 'object', required: ['sprite'], properties: { ...sprite, frame: N, layer: where.layer, rulers: { type: 'boolean', description: 'Column/row rulers (default true)' } } },
    run: async a => text(await http('GET', D(a.sprite, 'canvas.txt') + q({ frame: a.frame, layer: a.layer, rulers: a.rulers === false ? '0' : undefined }))) },
  { name: 'tandem_view', description: 'Look at a sprite as a PNG image. Use scale 1 to judge it at real size, and 8 with grid to inspect pixels.',
    inputSchema: { type: 'object', required: ['sprite'], properties: { ...sprite, frame: N, layer: where.layer, scale: { type: 'integer', description: '1 to 64, default 8' }, grid: B } },
    run: async a => image(await http('GET', D(a.sprite, 'canvas.png') + q({ frame: a.frame, layer: a.layer, scale: a.scale || 8, grid: a.grid }), null, true)) },
  { name: 'tandem_paint_rows', description: "Paint rows of characters at x, y. Without a legend the characters are the sprite's palette letters (as tandem_read prints them); '.' and ' ' leave a pixel alone, '_' clears it. With a legend, map your own characters to colours or palette slots. Unknown characters are refused and nothing is painted.",
    inputSchema: { type: 'object', required: ['sprite', 'rows'], properties: { ...sprite, x: N, y: N, rows: { type: 'array', items: S }, legend: { type: 'object', additionalProperties: colour }, ...where } },
    run: async a => text(await http('POST', D(a.sprite, 'rows'), { x: a.x || 0, y: a.y || 0, rows: a.rows, legend: a.legend, ...target(a), ...who(a) })) },
  { name: 'tandem_set_pixels', description: 'Set individual pixels: a list of [x, y, colour].',
    inputSchema: { type: 'object', required: ['sprite', 'pixels'], properties: { ...sprite, pixels: { type: 'array', items: { type: 'array' } }, ...where } },
    run: async a => text(await http('POST', D(a.sprite, 'pixels'), { pixels: a.pixels, ...target(a), ...who(a) })) },
  { name: 'tandem_shape', description: 'Draw a shape. rect: x, y, w, h, outline. line: x0, y0, x1, y1. ellipse: x, y, w, h, filled. fill: x, y, mode (touching | diagonal | all); give a and b (and level, matrix) instead of color for an ordered Bayer dither fill (level 0 = all a .. matrix² = all b; 8 of 16 is a checkerboard). gradient: x, y, w, h, a and b (or colors: a list), direction (down | up | right | left), matrix, only ("painted" keeps empty pixels empty): a dithered gradient, the pixel-art way to fade or shade without new colours. fill with pattern {cells: rows of colour indexes, colors: [a, b, ...]} tiles the region (anchored at 0,0; a "." / null cell or a "keep" colour leaves the pixel alone). Every shape takes onlyOver to change just the pixels of one colour.',
    inputSchema: { type: 'object', required: ['sprite', 'shape'], properties: { ...sprite, shape: { enum: ['rect', 'line', 'ellipse', 'fill', 'gradient'] }, color: colour,
      x: N, y: N, w: N, h: N, x0: N, y0: N, x1: N, y1: N, outline: B, filled: B, mode: { enum: ['touching', 'diagonal', 'all'] },
      a: colour, b: colour, colors: { type: 'array', items: colour }, level: { type: 'integer', description: 'Dither fill: how much of b, 0 to matrix² (16 for 4x4)' },
      matrix: { enum: [2, 4, 8], description: 'Bayer matrix size, default 4' }, direction: { enum: ['down', 'up', 'right', 'left'] }, only: { enum: ['painted'] },
      pattern: { type: 'object', description: 'Fill: {cells: [[0, 1], [1, 0]] or ["01", "10"], colors: [a, b]}', properties: { cells: { type: 'array' }, colors: { type: 'array', items: { type: ['string', 'integer', 'null'] } } } }, ...where } },
    run: async a => {
      const { sprite: s, shape, a: ca, b: cb, level, matrix, ...rest } = a;
      const body = shape === 'fill' && ca !== undefined ? { ...rest, dither: { a: ca, b: cb, level, matrix } } : shape === 'gradient' ? { ...rest, a: ca, b: cb, matrix } : rest;
      return text(await http('POST', D(s, shape), { ...body, ...target(a), ...who(a) }));
    } },
  { name: 'tandem_notes', description: "A sprite's shared notes: short comments with author and time, optionally pinned to a pixel (x, y, frame) so a marker shows on the canvas. Use them for review comments instead of painting marks: pin each to the pixel it is about. Actions: list; add {text, x?, y?, frame?}; resolve {id}; reopen {id}; delete {id}.",
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['list', 'add', 'resolve', 'reopen', 'delete'] }, id: S, text: S, x: N, y: N, frame: N, author: S } },
    run: async a => {
      if (a.action === 'list') return text((await http('GET', D(a.sprite, 'notes'))).notes);
      const body = a.action === 'add' ? { add: { text: a.text, ...(a.x !== undefined ? { x: a.x, y: a.y, frame: a.frame } : {}) } }
        : a.action === 'delete' ? { delete: a.id } : { resolve: a.id, resolved: a.action === 'resolve' };
      const j = await http('POST', D(a.sprite, 'notes'), { ...body, ...who(a) });
      return text(j.note);
    } },
  { name: 'tandem_undo', description: 'Undo your own last edit on a sprite (or redo with redo: true).', inputSchema: { type: 'object', required: ['sprite'], properties: { ...sprite, redo: B, author: S } },
    run: async a => text(await http('POST', D(a.sprite, a.redo ? 'redo' : 'undo'), who(a))) },
  { name: 'tandem_palette', description: "Read or change a sprite's palette. Pixels store palette slots, so set recolours every pixel in a slot. Actions: get; add {colors}; set {index, color}; remove {index}; insert {at, colors} (a ramp next to its base); replace {colors}; lospec {name, append}; lock; unlock (locked: new colours snap to the nearest slot); ramp {base (hex or slot), steps, lightness [lo, hi]?, step?, hueShift (deg: shadows cooler, highlights warmer), chroma (taper | flat), insert} builds an OKLCH ramp with even lightness steps, dark to light (without insert it only returns the colours); audit {ramps?} gives each colour's OKLCH and whether each ramp's lightness steps are even, with fixes; swap {from: [slots], to: [colors], copy?} recolours slots in place, or into a new sprite when copy is true or a name.",
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['get', 'add', 'set', 'remove', 'insert', 'replace', 'lospec', 'lock', 'unlock', 'ramp', 'audit', 'swap'] },
      colors: { type: 'array', items: S }, index: N, color: S, at: N, name: S, append: B, author: S,
      base: { type: ['string', 'integer'], description: 'ramp: base colour (#hex) or palette slot' }, steps: N, lightness: { type: 'array', items: { type: 'number' } }, step: { type: 'number' },
      hueShift: { type: 'number' }, chroma: { enum: ['taper', 'flat'] }, insert: B,
      ramps: { type: 'array', items: { type: 'array', items: N }, description: 'audit: name the ramps as lists of slots (default: found in palette order)' },
      from: { type: 'array', items: { type: ['integer', 'string'] } }, to: { type: 'array', items: S }, copy: { type: ['boolean', 'string'] } } },
    run: async a => {
      if (a.action === 'get') { const s = await http('GET', D(a.sprite, 'canvas')); return text({ palette: s.palette, locked: s.locked }); }
      if (a.action === 'audit') return text(await http('GET', D(a.sprite, 'palette') + q({ ramps: a.ramps && a.ramps.length ? a.ramps.map(r => r.join(',')).join(';') : undefined })));
      if (a.action === 'add') { let r; for (const c of a.colors || []) r = await http('POST', D(a.sprite, 'palette'), { add: c, ...who(a) }); return text(r || {}); }
      const map = { set: { set: { index: a.index, color: a.color } }, remove: { remove: a.index }, insert: { insert: { at: a.at, colors: a.colors } },
        replace: { colors: a.colors }, lospec: { lospec: a.name, mode: a.append ? 'append' : 'replace' }, lock: { locked: true }, unlock: { locked: false },
        ramp: { ramp: { base: a.base, steps: a.steps, lightness: a.lightness, step: a.step, hueShift: a.hueShift, chroma: a.chroma, insert: !!a.insert } },
        swap: { swap: { from: a.from, to: a.to, ...(a.copy ? { copy: a.copy } : {}) } } };
      return text(await http('POST', D(a.sprite, 'palette'), { ...map[a.action], ...who(a) }));
    } },
  { name: 'tandem_variant', description: 'Make a recoloured copy of a sprite (faction, biome, time of day, equipment): same pixels, frames and layers, with palette colours swapped. map keys are palette slots or the sprite\'s own #hex colours. Returns the new sprite id.',
    inputSchema: { type: 'object', required: ['sprite', 'map'], properties: { ...sprite, name: S, map: { type: 'object', additionalProperties: S }, project: { ...project, description: 'Where the copy goes (default: the source sprite\'s project)' }, author: S } },
    run: async a => text(await http('POST', D(a.sprite, 'variant'), { name: a.name, map: a.map, project: a.project, ...who(a) })) },
  { name: 'tandem_layers', description: 'List or change layers (index 0 is the bottom). Actions: list; add {name}; duplicate {id}; set {id, name?, visible?, locked?, opacity?}; move {id, to}; merge {id} (into the layer below); remove {id}; accept {id} / reject {id} (a draft).',
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['list', 'add', 'duplicate', 'set', 'move', 'merge', 'remove', 'accept', 'reject'] },
      id: { type: ['integer', 'string'] }, name: S, visible: B, locked: B, opacity: { type: 'number' }, to: N, author: S } },
    run: async a => {
      if (a.action === 'list') return text((await http('GET', D(a.sprite, 'canvas'))).layers);
      const body = { add: { add: { name: a.name } }, duplicate: { duplicate: a.id }, set: { set: { id: a.id, name: a.name, visible: a.visible, locked: a.locked, opacity: a.opacity } },
        move: { move: { id: a.id, to: a.to } }, merge: { merge: a.id }, remove: { remove: a.id }, accept: { accept: a.id }, reject: { reject: a.id } }[a.action];
      return text(await http('POST', D(a.sprite, 'layers'), { ...body, ...who(a) }));
    } },
  { name: 'tandem_frames', description: 'List or change animation frames. Actions: list (with ticks and how it plays); add {after?, copy?}; time {index, ms}; ticks {index, ticks} (60 Hz display ticks: 4 = 15 fps, 5 = 12 fps, 6 = 10 fps; hold a key pose with more ticks, not duplicate frames); move {from, to}; remove {index}; loop {loop: loop | pingpong | once | auto} (idle loops or ping-pongs, walks loop, attack/hurt/death play once and hold the last frame; auto guesses from the name).',
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['list', 'add', 'time', 'ticks', 'move', 'remove', 'loop'] }, after: N, copy: B, index: N, ms: N, ticks: N, from: N, to: N,
      loop: { enum: ['loop', 'pingpong', 'once', 'auto'] }, author: S } },
    run: async a => {
      if (a.action === 'list') { const c = await http('GET', D(a.sprite, 'canvas')); return text({ loop: c.loop, loopSource: c.loopSource, frames: c.frames.map((f, i) => ({ index: i, id: f.id, duration: f.duration, ticks: f.ticks })) }); }
      if (a.action === 'loop') return text(await http('POST', D(a.sprite, 'settings'), { loop: a.loop === 'auto' ? null : a.loop, ...who(a) }));
      const body = { add: { add: { after: a.after, copy: !!a.copy } }, time: { set: { index: a.index, duration: a.ms } }, ticks: { set: { index: a.index, ticks: a.ticks } }, move: { move: { from: a.from, to: a.to } }, remove: { remove: a.index } }[a.action];
      return text(await http('POST', D(a.sprite, 'frames'), { ...body, ...who(a) }));
    } },
  { name: 'tandem_lint', description: 'Check a frame for pixel-art faults: stray pixels, doubled corners, lone specks, near-duplicate or unused colours, plus the craft checks (jaggy staircases, banding, super-pixels, pillow shading, outer-edge AA, OKLab ramps, pure black, readability on grey and brown). Each comes with coordinates and a fix, and `light` estimates the light direction. Run it after painting. `animation: true` checks every frame and the animation instead: ground-line swim, one-frame pixel flashes, durations off whole 60 Hz ticks, duplicate frames, a frame or layer lit from the wrong side.',
    inputSchema: { type: 'object', required: ['sprite'], properties: { ...sprite, frame: N, layer: where.layer,
      animation: { type: 'boolean', description: 'Check all frames and the animation (the anim-lint route) instead of one frame' },
      checks: { type: 'string', description: 'Comma-separated kinds to keep, e.g. "jaggy,banding,ticks" (default all)' },
      doubles: { type: 'string', enum: ['all', 'edge'], description: 'edge: judge doubled corners only on the silhouette, for art whose interior lines are a deliberate style' },
      options: { type: 'object', description: 'Thresholds to tune to approved art, e.g. {"jaggy": 1.6, "deltaE": 0.02, "flat": 0.3}. See AGENTS.md for the list', additionalProperties: { type: 'number' } } } },
    run: async a => text(await http('GET', D(a.sprite, a.animation ? 'anim-lint' : 'lint') + q({ frame: a.animation ? undefined : a.frame, layer: a.animation ? undefined : a.layer, checks: a.checks, doubles: a.doubles, ...(a.options || {}) }))) },
  { name: 'tandem_compare', description: "Compare a frame with a reference PNG from the library: size, shape, colours, dark-pixel share, fill, and notes on what differs. cell + index measure one cell of a sheet; an enlarged reference is measured at 1x and an opaque backdrop is ignored (the notes say so). dark overrides the dark cutoff (OKLab lightness, 0.33 by default plus the art's outline colours).",
    inputSchema: { type: 'object', required: ['sprite', 'ref'], properties: { ...sprite, ref: S, frame: N, ...cellArgs, dark: { type: 'number', description: 'OKLab L cutoff for dark pixels, 0 to 1' } } },
    run: async a => text(await http('GET', D(a.sprite, 'compare') + q({ ref: a.ref, frame: a.frame, crop: a.crop, cell: a.cell, index: a.index, dark: a.dark }))) },
  { name: 'tandem_diff', description: "Pixel diff of a frame against a reference (or one cell of a sheet): exact (share of pixels whose colour matches), silhouette (overlap of the shapes), placement (shapes right even if colours differ), bestShift (the move of your frame within 2 px that scores best) and the mismatched pixels as [x, y, yours, theirs]. With image: true it returns the frame with mismatches framed in red instead. Use it to check a copy exercise or a registration; for original work prefer tandem_compare.",
    inputSchema: { type: 'object', required: ['sprite', 'ref'], properties: { ...sprite, ref: S, frame: N, ...cellArgs, image: B, scale: N } },
    run: async a => {
      const qs = { ref: a.ref, frame: a.frame, crop: a.crop, cell: a.cell, index: a.index };
      if (a.image) return image(await http('GET', D(a.sprite, 'diff.png') + q({ ...qs, scale: a.scale || 8 }), null, true));
      return text(await http('GET', D(a.sprite, 'diff') + q(qs)));
    } },
  { name: 'tandem_ref_palette', description: "The distinct colours of a reference image (or one cell of a sheet) with pixel counts, commonest first: an eyedropper for building a palette to measure against.",
    inputSchema: { type: 'object', required: ['ref'], properties: { ref: S, ...cellArgs } },
    run: async a => text(await http('GET', `/api/refs/${encodeURIComponent(a.ref)}/palette` + q({ crop: a.crop, cell: a.cell, index: a.index }))) },
  { name: 'tandem_references', description: "List the reference library, and which references a sprite uses (pass sprite), with the crop saved on that sprite for each (crops: name -> {x, y, w, h} at 1x; compare and diff use it). View one with tandem_view_reference. References are for proportions, palette and outline weight: paint original work, never copy one pixel for pixel.",
    inputSchema: { type: 'object', properties: { sprite: S } },
    run: async a => text({ library: await http('GET', '/api/refs'), ...(a.sprite ? await http('GET', D(a.sprite, 'canvas')).then(c => ({ sprite: c.refs, crops: c.refCrops || {} })) : {}) }) },
  { name: 'tandem_view_reference', description: 'Look at a reference image from the library.', inputSchema: { type: 'object', required: ['name'], properties: { name: S } },
    run: async a => { const buf = await http('GET', `/refs/${encodeURIComponent(a.name)}`, null, true); return { content: [{ type: 'image', data: buf.toString('base64'), mimeType: /\.png$/i.test(a.name) ? 'image/png' : /\.gif$/i.test(a.name) ? 'image/gif' : /\.webp$/i.test(a.name) ? 'image/webp' : 'image/jpeg' }] }; } },
  { name: 'tandem_settings', description: "Set a sprite's tile grid size (0 turns it off). Keep tiles and parts on its lines.",
    inputSchema: { type: 'object', required: ['sprite', 'grid'], properties: { ...sprite, grid: N, author: S } },
    run: async a => text(await http('POST', D(a.sprite, 'settings'), { grid: a.grid, ...who(a) })) },
  { name: 'tandem_import', description: "Make a new sprite from PNG files on disk. One PNG becomes a sprite (a sprite sheet is split into frameWidth x frameHeight frames; empty cells are skipped); several PNGs become one sprite with each file a frame, in name order. Exact colours become the palette (256 at most; index painted art first). Semi-transparent pixels round to solid or clear. Returns the new sprite's id. Only import art you may use: references stay references.",
    inputSchema: { type: 'object', required: ['paths'], properties: { paths: { type: 'array', items: S }, name: S, frameWidth: N, frameHeight: N, project, author: S } },
    run: async a => {
      const files = [].concat(a.paths).map(f => path.resolve(String(f).replace(/^~(?=\/)/, process.env.HOME || '~'))).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
      if (!files.length) throw new Error('Give at least one PNG path.');
      const up = async (route, file) => {
        let r; try { r = await fetch(BASE + route, { method: 'POST', headers: TOKEN_H, body: fs.readFileSync(file) }); }
        catch (e) { throw new Error(e.code === 'ENOENT' ? `No file at ${file}.` : `Tandem is not running at ${BASE}.`); }
        const j = await r.json(); if (!r.ok) throw new Error(`${path.basename(file)}: ${j.error}`); return j;
      };
      const author = who(a).author, name = a.name || path.basename(files[0]).replace(/\.png$/i, '').replace(/[_-]+/g, ' ').trim();
      let j = await up('/api/import' + q({ name, fw: a.frameWidth, fh: a.frameHeight, author, project: a.project }), files[0]);
      const id = j.id;
      for (const f of files.slice(1)) j = await up(D(id, 'import-frame') + q({ author }), f);
      return text({ ...j, id });
    } },
  { name: 'tandem_export', description: 'Write an export to a file: png (one frame), gif (the animation; pingpong and once honoured), sheet (sprite sheet PNG) or json (its Aseprite-style data with ticks, loop and the cell rects inside any extrusion), preview (one frame upscaled by a whole number to at least 512 px a side, for sharing), or godot (path is a folder: the sheet PNG, a SpriteFrames .tres with regions, tick durations and loop, and README-godot.txt; extruded 1 px unless extrude is given). scale is whole numbers only. pad spaces cells; extrude repeats each cell\'s border pixels outward (1-2 px) so filtering never samples a neighbour.',
    inputSchema: { type: 'object', required: ['sprite', 'kind', 'path'], properties: { ...sprite, kind: { enum: ['png', 'gif', 'sheet', 'json', 'preview', 'godot'] }, path: S, scale: N, frame: N, columns: N, pad: N, extrude: N } },
    run: async a => {
      const out = path.resolve(a.path.replace(/^~(?=\/)/, process.env.HOME || '~'));
      const opts = { scale: a.kind === 'preview' ? undefined : a.scale || 1, frame: a.frame, columns: a.columns, pad: a.pad, extrude: a.extrude };
      if (a.kind === 'godot') {
        const id = String(a.sprite).replace(/[^a-z0-9-]/g, ''), o = { ...opts, extrude: a.extrude ?? 1 };
        fs.mkdirSync(out, { recursive: true });
        const png = path.join(out, `${id}-sheet.png`), tres = path.join(out, `${id}.tres`), readme = path.join(out, 'README-godot.txt');
        fs.writeFileSync(png, await http('GET', D(a.sprite, 'sheet.png') + q(o), null, true));
        fs.writeFileSync(tres, await http('GET', D(a.sprite, 'godot.tres') + q({ ...o, texture: `res://${id}-sheet.png` }), null, true));
        fs.writeFileSync(readme, await http('GET', '/api/godot-readme', null, true));
        return text(`Wrote ${png}, ${tres} and ${readme}. In Godot: filter Nearest, mipmaps off; the regions already have Filter Clip on.`);
      }
      const route = { png: 'canvas.png', gif: 'anim.gif', sheet: 'sheet.png', json: 'sheet.json', preview: 'preview.png' }[a.kind];
      const buf = await http('GET', D(a.sprite, route) + q(opts), null, true);
      fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, buf);
      return text(`Wrote ${out} (${buf.length} bytes).`);
    } },

  // ---------- tile maps ----------
  { name: 'tandem_map_list', description: 'List the tile maps: id, name, size in cells, tile size, tileset sprite, layers, markers, project. Pass project to list one project (or "unsorted").', inputSchema: { type: 'object', properties: { project } },
    run: async a => text(await http('GET', '/api/maps' + q({ project: a.project === null ? 'unsorted' : a.project }))) },
  { name: 'tandem_map_create', description: 'Make a tile map: width x height cells (up to 1024 a side) with floor, walls and objects layers. tileset is a sprite id whose frames (or tile-grid cells) are the tiles. stamps "redline" gives the REDLINE // 1989 marker set (P player, l b i g weapons). Or pass ascii (a REDLINE map text) to import it: tiles are matched by their character, and without a tileset a placeholder one is made. Returns its id.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: S, width: N, height: N, tileset: S, stamps: { enum: ['redline', 'default'] }, ascii: { type: 'string', description: 'A REDLINE ASCII map to import instead of an empty map' }, project, author: S } },
    run: async a => text(await http('POST', '/api/maps', { name: a.name, width: a.width, height: a.height, tileset: a.tileset, stamps: a.stamps, ascii: a.ascii, project: a.project, ...who(a) })) },
  { name: 'tandem_map_read', description: "Read a map (or a region of it) as text: a legend (tile characters with names, flags and groups; marker characters), then one character per cell with rulers. ' ' is empty. Without layer, each cell shows its top marker or tile. Start here before painting a map; the same characters go back to tandem_map_paint mode rows.",
    inputSchema: { type: 'object', required: ['map'], properties: { map: S, layer: { type: ['integer', 'string'] }, x: N, y: N, w: N, h: N, rulers: B } },
    run: async a => text(await http('GET', `/api/m/${encodeURIComponent(a.map)}/map.txt` + q({ layer: a.layer, x: a.x, y: a.y, w: a.w, h: a.h, rulers: a.rulers === false ? '0' : undefined }))) },
  { name: 'tandem_map_view', description: 'Look at a map (or a region) as a PNG of its tiles, markers drawn as squares in their kind colour. scale 1-8 at full tile size; tile=N draws each cell N pixels wide instead (for a whole big map).',
    inputSchema: { type: 'object', required: ['map'], properties: { map: S, x: N, y: N, w: N, h: N, scale: N, tile: N, grid: B, layer: { type: ['integer', 'string'] } } },
    run: async a => image(await http('GET', `/api/m/${encodeURIComponent(a.map)}/map.png` + q({ x: a.x, y: a.y, w: a.w, h: a.h, scale: a.scale, tile: a.tile, grid: a.grid, layer: a.layer }), null, true)) },
  { name: 'tandem_map_paint', description: "Paint tiles on a map layer (default: the top tiles layer). A tile is its index, its character, its name, or null to erase. mode cells: cells [[x, y, tile], ...]. rect: x, y, w, h, tile, outline. fill: x, y, tile, all (every cell of that tile on the layer). rows: x, y, rows of characters as tandem_map_read prints them (' ' leaves a cell, '_' empties it; layer \"auto\" puts each character on its own layer and turns stamp characters into markers). move: x, y, w, h, dx, dy, copy (a block with its markers). turn: x, y, w?, h?, transform: turns or flips the tiles already placed there. cells, rect and fill also take transform (r90, r180, r270 clockwise; h mirror; v upside down; or 0-7), to paint the tile turned; cells items may carry it as a 4th element. Quarter turns need square tiles. vary: pick a random variant (tiles sharing the tile's group), never the same variant as the cell to its left or above. Each call is one undo step.",
    inputSchema: { type: 'object', required: ['map', 'mode'], properties: { map: S, mode: { enum: ['cells', 'rect', 'fill', 'rows', 'move', 'turn'] }, layer: { type: ['integer', 'string'] },
      cells: { type: 'array', items: { type: 'array' } }, x: N, y: N, w: N, h: N, dx: N, dy: N, tile: { type: ['integer', 'string', 'null'] }, outline: B, all: B, copy: B,
      rows: { type: 'array', items: S }, legend: { type: 'object' }, vary: B, seed: N, transform: { type: ['integer', 'string'] }, author: S } },
    run: async a => {
      const { map, mode, all, ...rest } = a;
      return text(await http('POST', `/api/m/${encodeURIComponent(map)}/${mode}`, { ...rest, ...(all ? { mode: 'all' } : {}), ...who(a) }));
    } },
  { name: 'tandem_map_markers', description: 'Markers on a map\'s objects layer: spawns, enemies, pickups, doors, props (one per cell). Actions: list; add {x, y, kind, name?, char?, props?} or {x, y, stamp: "P"}; move {id, x, y}; set {id, kind?, name?, char?, props?}; remove {id}; stamp {char, kind, name} adds a stamp (a marker preset with a character, used by rows and ASCII import); stamps_redline uses the REDLINE set.',
    inputSchema: { type: 'object', required: ['map', 'action'], properties: { map: S, action: { enum: ['list', 'add', 'move', 'set', 'remove', 'stamp', 'stamps_redline'] }, id: S, x: N, y: N, kind: S, name: S, char: S, stamp: S, props: { type: 'object' }, layer: { type: ['integer', 'string'] }, author: S } },
    run: async a => {
      const M = r => `/api/m/${encodeURIComponent(a.map)}/${r}`;
      if (a.action === 'list') return text(await http('GET', M('markers')));
      if (a.action === 'stamp') return text(await http('POST', M('stamps'), { add: { char: a.char, kind: a.kind, name: a.name }, ...who(a) }));
      if (a.action === 'stamps_redline') return text(await http('POST', M('stamps'), { preset: 'redline', ...who(a) }));
      const pick = ks => Object.fromEntries(ks.filter(k => a[k] !== undefined).map(k => [k, a[k]]));
      const body = a.action === 'add' ? { add: pick(['x', 'y', 'kind', 'name', 'char', 'stamp', 'props', 'layer']) } : a.action === 'move' ? { move: pick(['id', 'x', 'y']) }
        : a.action === 'set' ? { set: pick(['id', 'kind', 'name', 'char', 'props']) } : { remove: a.id };
      return text(await http('POST', M('markers'), { ...body, ...who(a) }));
    } },
  { name: 'tandem_map_layers', description: "A map's layers (index 0 is the bottom). Actions: list; add {name, kind: tiles | objects, above?}; set {layer, name?, visible?, locked?}; move {layer, to}; remove {layer}. A locked layer refuses edits.",
    inputSchema: { type: 'object', required: ['map', 'action'], properties: { map: S, action: { enum: ['list', 'add', 'set', 'move', 'remove'] }, layer: { type: ['integer', 'string'] }, name: S, kind: { enum: ['tiles', 'objects'] }, above: { type: ['integer', 'string'] }, visible: B, locked: B, to: N, author: S } },
    run: async a => {
      const M = r => `/api/m/${encodeURIComponent(a.map)}/${r}`;
      if (a.action === 'list') return text((await http('GET', M('map'))).layers);
      const body = a.action === 'add' ? { add: { name: a.name, kind: a.kind, above: a.above } } : a.action === 'set' ? { set: { id: a.layer, name: a.name, visible: a.visible, locked: a.locked } }
        : a.action === 'move' ? { move: { id: a.layer, to: a.to } } : { remove: a.layer };
      return text(await http('POST', M('layers'), { ...body, ...who(a) }));
    } },
  { name: 'tandem_map_tiles', description: "A tileset's tiles and what they mean. list: each tile's index, character (the ASCII views and REDLINE export use it), name, flags (solid, door, spawn …) and group (tiles in one group are variants of each other, for vary). set {tile, name?, char?, flags?, group?}: describe a tile. Give map (its tileset) or tileset (a sprite id).",
    inputSchema: { type: 'object', required: ['action'], properties: { map: S, tileset: S, action: { enum: ['list', 'set'] }, tile: N, name: S, char: { type: ['string', 'null'] }, flags: { type: 'array', items: S }, group: S } },
    run: async a => {
      const ts = a.tileset || (await http('GET', `/api/m/${encodeURIComponent(a.map)}/map`)).tileset;
      if (!ts) throw new Error('Give map or tileset.');
      if (a.action === 'list') return text(await http('GET', `/api/tilesets/${encodeURIComponent(ts)}`));
      const set = Object.fromEntries(['tile', 'name', 'char', 'flags', 'group'].filter(k => a[k] !== undefined).map(k => [k, a[k]]));
      return text(await http('POST', `/api/tilesets/${encodeURIComponent(ts)}`, { set }));
    } },
  { name: 'tandem_map_undo', description: 'Undo (or redo) your own last map edit. Cells or markers someone else has changed since are left alone.',
    inputSchema: { type: 'object', required: ['map'], properties: { map: S, redo: B, author: S } },
    run: async a => text(await http('POST', `/api/m/${encodeURIComponent(a.map)}/${a.redo ? 'redo' : 'undo'}`, who(a))) },
  { name: 'tandem_map_import', description: 'Paint a REDLINE ASCII map text over an existing map at x, y: each character goes to its own layer (solid tiles to walls, others to floor, stamp characters become markers standing on floor). One undo step. To make a new map from ASCII, use tandem_map_create with ascii.',
    inputSchema: { type: 'object', required: ['map', 'ascii'], properties: { map: S, ascii: S, x: N, y: N, author: S } },
    run: async a => text(await http('POST', `/api/m/${encodeURIComponent(a.map)}/import`, { ascii: a.ascii, x: a.x, y: a.y, ...who(a) })) },
  { name: 'tandem_map_export', description: 'Save a map to a file. kind redline: the ASCII level file exactly as REDLINE\'s scripts/level.gd reads it (round-trips an imported file byte for byte). png: a picture (scale, or tile for pixels per cell). godot: out is a folder; writes the tiles atlas, a TileSet .tres (name, char, flags as custom data; solid tiles collide) and a .tscn with a TileMapLayer per tiles layer and a Marker2D per marker; res is that folder\'s res:// path (default res://<folder name>).',
    inputSchema: { type: 'object', required: ['map', 'kind', 'out'], properties: { map: S, kind: { enum: ['redline', 'png', 'godot'] }, out: { type: 'string', description: 'Absolute path to write (a folder for godot)' }, res: S, scale: N, tile: N } },
    run: async a => {
      const M = r => `/api/m/${encodeURIComponent(a.map)}/${r}`;
      if (a.kind === 'godot') {
        const res = String(a.res || `res://${path.basename(path.resolve(a.out))}`).replace(/\/$/, ''), id = a.map;
        fs.mkdirSync(a.out, { recursive: true });
        const files = { [`${id}-tiles.png`]: M('tiles.png'), [`${id}-tileset.tres`]: M('godot-tileset.tres') + q({ texture: `${res}/${id}-tiles.png` }),
          [`${id}.tscn`]: M('godot.tscn') + q({ tileset: `${res}/${id}-tileset.tres` }), 'README-godot-map.txt': M('godot-readme') };
        for (const [f, route] of Object.entries(files)) fs.writeFileSync(path.join(a.out, f), await http('GET', route, null, true));
        return text(`Wrote ${Object.keys(files).map(f => path.join(a.out, f)).join(', ')}. Paths inside point at ${res}.`);
      }
      const buf = await http('GET', a.kind === 'redline' ? M('redline.txt') : M('map.png') + q({ scale: a.scale, tile: a.tile }), null, true);
      fs.mkdirSync(path.dirname(a.out), { recursive: true }); fs.writeFileSync(a.out, buf);
      return text(`Wrote ${a.out} (${buf.length} bytes).`);
    } },
];

// ---------- MCP over stdio ----------
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
async function handle(m) {
  if (m.method === 'initialize') return { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
    serverInfo: { name: 'tandem', version: '0.5.0' },
    instructions: 'Tandem is a shared pixel editor: a person paints in the browser while you paint through these tools. Read a sprite (tandem_read) before painting, prefer drafts on sprites that are not yours, run tandem_lint after painting, and never clear or delete what you did not make. Tile maps (levels) have their own tandem_map_* tools: read a map with tandem_map_read before painting it.' };
  if (m.method === 'ping') return {};
  if (m.method === 'tools/list') return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
  if (m.method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === m.params?.name);
    if (!tool) throw Object.assign(new Error(`No tool ${m.params?.name}`), { code: -32602 });
    try { return await tool.run(m.params.arguments || {}); }
    catch (e) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
  }
  throw Object.assign(new Error(`Method not found: ${m.method}`), { code: -32601 });
}
let buf = '', queue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    if (m.id === undefined || m.id === null) continue; // notifications (initialized, cancelled) need no reply
    // one request at a time, in order, so a paint never races the create before it
    queue = queue.then(() => handle(m)).then(result => send({ jsonrpc: '2.0', id: m.id, result }), e => send({ jsonrpc: '2.0', id: m.id, error: { code: e.code || -32603, message: e.message } }));
  }
});
