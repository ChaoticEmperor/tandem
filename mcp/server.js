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
const target = a => ({ ...(a.layer !== undefined ? { layer: a.layer } : {}), ...(a.frame !== undefined ? { frame: a.frame } : {}), ...(a.draft ? { draft: true } : {}) });
const text = t => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 1) }] });
const image = buf => ({ content: [{ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' }] });

// ---------- tools ----------
const S = { type: 'string' }, N = { type: 'integer' }, B = { type: 'boolean' };
const sprite = { sprite: { type: 'string', description: 'Sprite id (from tandem_list_sprites)' } };
const where = {
  layer: { type: ['integer', 'string'], description: 'Layer index (0 = bottom), id or name. Default: the top layer.' },
  frame: { type: 'integer', description: 'Frame index from 0. Default 0.' },
  draft: { type: 'boolean', description: 'Paint into your own draft layer, which the person accepts or rejects.' },
  author: { type: 'string', description: 'Your name, shown to the person. Default from TANDEM_AUTHOR.' },
};
const cellArgs = {
  cell: { type: 'string', description: 'Frame size of a reference sheet as WxH (e.g. 24x24), to measure one cell of it' },
  index: { type: 'integer', description: 'Which cell, from 0, left to right then down' },
};
const colour = { type: ['string', 'integer', 'null'], description: '#rgb, #rrggbb, #rrggbbaa, a palette slot number, or null to clear' };

const TOOLS = [
  { name: 'tandem_list_sprites', description: 'List the sprites in the Tandem project: id, name, size, colours, layers, frames.', inputSchema: { type: 'object', properties: {} },
    run: async () => text(await http('GET', '/api/docs')) },
  { name: 'tandem_create_sprite', description: 'Make a new sprite. Returns its id.', inputSchema: { type: 'object', required: ['name', 'width', 'height'],
      properties: { name: S, width: N, height: N, palette: { type: 'array', items: S, description: 'Optional starting palette (hex colours)' } } },
    run: async a => text(await http('POST', '/api/docs', { name: a.name, width: a.width, height: a.height, palette: a.palette })) },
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
  { name: 'tandem_shape', description: 'Draw a shape. rect: x, y, w, h, outline. line: x0, y0, x1, y1. ellipse: x, y, w, h, filled. fill: x, y, mode (touching | diagonal | all).',
    inputSchema: { type: 'object', required: ['sprite', 'shape', 'color'], properties: { ...sprite, shape: { enum: ['rect', 'line', 'ellipse', 'fill'] }, color: colour,
      x: N, y: N, w: N, h: N, x0: N, y0: N, x1: N, y1: N, outline: B, filled: B, mode: { enum: ['touching', 'diagonal', 'all'] }, ...where } },
    run: async a => { const { sprite: s, shape, ...rest } = a; return text(await http('POST', D(s, shape), { ...rest, ...target(a), ...who(a) })); } },
  { name: 'tandem_undo', description: 'Undo your own last edit on a sprite (or redo with redo: true).', inputSchema: { type: 'object', required: ['sprite'], properties: { ...sprite, redo: B, author: S } },
    run: async a => text(await http('POST', D(a.sprite, a.redo ? 'redo' : 'undo'), who(a))) },
  { name: 'tandem_palette', description: "Read or change a sprite's palette. Pixels store palette slots, so set recolours every pixel in a slot. Actions: get; add {colors}; set {index, color}; remove {index}; insert {at, colors} (a ramp next to its base); replace {colors}; lospec {name, append}; lock; unlock (locked: new colours snap to the nearest slot).",
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['get', 'add', 'set', 'remove', 'insert', 'replace', 'lospec', 'lock', 'unlock'] },
      colors: { type: 'array', items: S }, index: N, color: S, at: N, name: S, append: B, author: S } },
    run: async a => {
      if (a.action === 'get') { const s = await http('GET', D(a.sprite, 'canvas')); return text({ palette: s.palette, locked: s.locked }); }
      const body = { add: undefined };
      if (a.action === 'add') { let r; for (const c of a.colors || []) r = await http('POST', D(a.sprite, 'palette'), { add: c, ...who(a) }); return text(r || {}); }
      const map = { set: { set: { index: a.index, color: a.color } }, remove: { remove: a.index }, insert: { insert: { at: a.at, colors: a.colors } },
        replace: { colors: a.colors }, lospec: { lospec: a.name, mode: a.append ? 'append' : 'replace' }, lock: { locked: true }, unlock: { locked: false } };
      return text(await http('POST', D(a.sprite, 'palette'), { ...map[a.action], ...who(a) }));
    } },
  { name: 'tandem_layers', description: 'List or change layers (index 0 is the bottom). Actions: list; add {name}; duplicate {id}; set {id, name?, visible?, locked?, opacity?}; move {id, to}; merge {id} (into the layer below); remove {id}; accept {id} / reject {id} (a draft).',
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['list', 'add', 'duplicate', 'set', 'move', 'merge', 'remove', 'accept', 'reject'] },
      id: { type: ['integer', 'string'] }, name: S, visible: B, locked: B, opacity: { type: 'number' }, to: N, author: S } },
    run: async a => {
      if (a.action === 'list') return text((await http('GET', D(a.sprite, 'canvas'))).layers);
      const body = { add: { add: { name: a.name } }, duplicate: { duplicate: a.id }, set: { set: { id: a.id, name: a.name, visible: a.visible, locked: a.locked, opacity: a.opacity } },
        move: { move: { id: a.id, to: a.to } }, merge: { merge: a.id }, remove: { remove: a.id }, accept: { accept: a.id }, reject: { reject: a.id } }[a.action];
      return text(await http('POST', D(a.sprite, 'layers'), { ...body, ...who(a) }));
    } },
  { name: 'tandem_frames', description: 'List or change animation frames. Actions: list; add {after?, copy?}; time {index, ms}; move {from, to}; remove {index}.',
    inputSchema: { type: 'object', required: ['sprite', 'action'], properties: { ...sprite, action: { enum: ['list', 'add', 'time', 'move', 'remove'] }, after: N, copy: B, index: N, ms: N, from: N, to: N, author: S } },
    run: async a => {
      if (a.action === 'list') return text((await http('GET', D(a.sprite, 'canvas'))).frames.map((f, i) => ({ index: i, id: f.id, duration: f.duration })));
      const body = { add: { add: { after: a.after, copy: !!a.copy } }, time: { set: { index: a.index, duration: a.ms } }, move: { move: { from: a.from, to: a.to } }, remove: { remove: a.index } }[a.action];
      return text(await http('POST', D(a.sprite, 'frames'), { ...body, ...who(a) }));
    } },
  { name: 'tandem_lint', description: 'Check a frame for pixel-art faults: stray pixels, doubled corners, lone specks, near-duplicate or unused colours, plus the craft checks (jaggy staircases, banding, super-pixels, pillow shading, outer-edge AA, OKLab ramps, pure black, readability on grey and brown). Each comes with coordinates and a fix, and `light` estimates the light direction. Run it after painting. `animation: true` checks every frame and the animation instead: ground-line swim, one-frame pixel flashes, durations off whole 60 Hz ticks, duplicate frames, a frame or layer lit from the wrong side.',
    inputSchema: { type: 'object', required: ['sprite'], properties: { ...sprite, frame: N, layer: where.layer,
      animation: { type: 'boolean', description: 'Check all frames and the animation (the anim-lint route) instead of one frame' },
      checks: { type: 'string', description: 'Comma-separated kinds to keep, e.g. "jaggy,banding,ticks" (default all)' },
      options: { type: 'object', description: 'Thresholds to tune to approved art, e.g. {"jaggy": 1.6, "deltaE": 0.02, "flat": 0.3}. See AGENTS.md for the list', additionalProperties: { type: 'number' } } } },
    run: async a => text(await http('GET', D(a.sprite, a.animation ? 'anim-lint' : 'lint') + q({ frame: a.animation ? undefined : a.frame, layer: a.animation ? undefined : a.layer, checks: a.checks, ...(a.options || {}) }))) },
  { name: 'tandem_compare', description: "Compare a frame with a reference PNG from the library: size, shape, colours, dark-pixel share, fill, and notes on what differs. cell + index measure one cell of a sheet; an enlarged reference is measured at 1x and an opaque backdrop is ignored (the notes say so). dark overrides the dark cutoff (OKLab lightness, 0.33 by default plus the art's outline colours).",
    inputSchema: { type: 'object', required: ['sprite', 'ref'], properties: { ...sprite, ref: S, frame: N, ...cellArgs, dark: { type: 'number', description: 'OKLab L cutoff for dark pixels, 0 to 1' } } },
    run: async a => text(await http('GET', D(a.sprite, 'compare') + q({ ref: a.ref, frame: a.frame, cell: a.cell, index: a.index, dark: a.dark }))) },
  { name: 'tandem_diff', description: "Pixel diff of a frame against a reference (or one cell of a sheet): exact (share of pixels whose colour matches), silhouette (overlap of the shapes), placement (shapes right even if colours differ), bestShift (the move of your frame within 2 px that scores best) and the mismatched pixels as [x, y, yours, theirs]. With image: true it returns the frame with mismatches framed in red instead. Use it to check a copy exercise or a registration; for original work prefer tandem_compare.",
    inputSchema: { type: 'object', required: ['sprite', 'ref'], properties: { ...sprite, ref: S, frame: N, ...cellArgs, image: B, scale: N } },
    run: async a => {
      const qs = { ref: a.ref, frame: a.frame, cell: a.cell, index: a.index };
      if (a.image) return image(await http('GET', D(a.sprite, 'diff.png') + q({ ...qs, scale: a.scale || 8 }), null, true));
      return text(await http('GET', D(a.sprite, 'diff') + q(qs)));
    } },
  { name: 'tandem_ref_palette', description: "The distinct colours of a reference image (or one cell of a sheet) with pixel counts, commonest first: an eyedropper for building a palette to measure against.",
    inputSchema: { type: 'object', required: ['ref'], properties: { ref: S, ...cellArgs } },
    run: async a => text(await http('GET', `/api/refs/${encodeURIComponent(a.ref)}/palette` + q({ cell: a.cell, index: a.index }))) },
  { name: 'tandem_references', description: "List the reference library, and which references a sprite uses (pass sprite). View one with tandem_view_reference. References are for proportions, palette and outline weight: paint original work, never copy one pixel for pixel.",
    inputSchema: { type: 'object', properties: { sprite: S } },
    run: async a => text({ library: await http('GET', '/api/refs'), ...(a.sprite ? { sprite: (await http('GET', D(a.sprite, 'canvas'))).refs } : {}) }) },
  { name: 'tandem_view_reference', description: 'Look at a reference image from the library.', inputSchema: { type: 'object', required: ['name'], properties: { name: S } },
    run: async a => { const buf = await http('GET', `/refs/${encodeURIComponent(a.name)}`, null, true); return { content: [{ type: 'image', data: buf.toString('base64'), mimeType: /\.png$/i.test(a.name) ? 'image/png' : /\.gif$/i.test(a.name) ? 'image/gif' : /\.webp$/i.test(a.name) ? 'image/webp' : 'image/jpeg' }] }; } },
  { name: 'tandem_settings', description: "Set a sprite's tile grid size (0 turns it off). Keep tiles and parts on its lines.",
    inputSchema: { type: 'object', required: ['sprite', 'grid'], properties: { ...sprite, grid: N, author: S } },
    run: async a => text(await http('POST', D(a.sprite, 'settings'), { grid: a.grid, ...who(a) })) },
  { name: 'tandem_import', description: "Make a new sprite from PNG files on disk. One PNG becomes a sprite (a sprite sheet is split into frameWidth x frameHeight frames; empty cells are skipped); several PNGs become one sprite with each file a frame, in name order. Exact colours become the palette (256 at most; index painted art first). Semi-transparent pixels round to solid or clear. Returns the new sprite's id. Only import art you may use: references stay references.",
    inputSchema: { type: 'object', required: ['paths'], properties: { paths: { type: 'array', items: S }, name: S, frameWidth: N, frameHeight: N, author: S } },
    run: async a => {
      const files = [].concat(a.paths).map(f => path.resolve(String(f).replace(/^~(?=\/)/, process.env.HOME || '~'))).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
      if (!files.length) throw new Error('Give at least one PNG path.');
      const up = async (route, file) => {
        let r; try { r = await fetch(BASE + route, { method: 'POST', headers: TOKEN_H, body: fs.readFileSync(file) }); }
        catch (e) { throw new Error(e.code === 'ENOENT' ? `No file at ${file}.` : `Tandem is not running at ${BASE}.`); }
        const j = await r.json(); if (!r.ok) throw new Error(`${path.basename(file)}: ${j.error}`); return j;
      };
      const author = who(a).author, name = a.name || path.basename(files[0]).replace(/\.png$/i, '').replace(/[_-]+/g, ' ').trim();
      let j = await up('/api/import' + q({ name, fw: a.frameWidth, fh: a.frameHeight, author }), files[0]);
      const id = j.id;
      for (const f of files.slice(1)) j = await up(D(id, 'import-frame') + q({ author }), f);
      return text({ ...j, id });
    } },
  { name: 'tandem_export', description: 'Write an export to a file: png (one frame), gif (the animation), sheet (sprite sheet PNG) or json (its Aseprite-style data).',
    inputSchema: { type: 'object', required: ['sprite', 'kind', 'path'], properties: { ...sprite, kind: { enum: ['png', 'gif', 'sheet', 'json'] }, path: S, scale: N, frame: N, columns: N } },
    run: async a => {
      const route = { png: 'canvas.png', gif: 'anim.gif', sheet: 'sheet.png', json: 'sheet.json' }[a.kind];
      const buf = await http('GET', D(a.sprite, route) + q({ scale: a.scale || 1, frame: a.frame, columns: a.columns }), null, true);
      const out = path.resolve(a.path.replace(/^~(?=\/)/, process.env.HOME || '~'));
      fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, buf);
      return text(`Wrote ${out} (${buf.length} bytes).`);
    } },
];

// ---------- MCP over stdio ----------
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
async function handle(m) {
  if (m.method === 'initialize') return { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
    serverInfo: { name: 'tandem', version: '0.5.0' },
    instructions: 'Tandem is a shared pixel editor: a person paints in the browser while you paint through these tools. Read a sprite (tandem_read) before painting, prefer drafts on sprites that are not yours, run tandem_lint after painting, and never clear or delete what you did not make.' };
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
