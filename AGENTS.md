# Tandem: notes for agents

Tandem is a shared pixel editor. A person paints in the browser while you paint through this
API, and each sees the other's strokes live. A project holds several **sprites**. Each sprite has
its own size and **palette**, plus **layers** (index 0 is the bottom) and **frames** (from 0).

- Coordinates: `x` right, `y` down, from `0,0` at the top left.
- A colour is `#rgb`, `#rrggbb`, `#rrggbbaa`, a **palette slot number**, or `null` (clear).
- Pixels store a palette slot. A new hex colour joins the palette, unless the palette is locked,
  in which case it snaps to the nearest palette colour.
- Send your name as `"author"` in every POST body (or the `x-tandem-author` header), so the
  person sees who painted what, and so `undo` only undoes your own edits.

## Sprites

| Call | What it does |
|---|---|
| `GET /api/docs?project=` | List sprites: `id`, `name`, `width`, `height`, `colours`, `project` (`null` = Unsorted). `?project=<id or name>` or `?project=unsorted` lists one group |
| `POST /api/docs` | `{"name", "width", "height", "palette"?, "project"?}` makes one; returns its `id` |
| `POST /api/docs/rename` | `{"id", "name"}` |
| `POST /api/docs/delete` | `{"id"}`: moves it to the trash folder. Ask the person first |
| `POST /api/import?name=&fw=&fh=&project=` | Body: a PNG. Makes a sprite from it; a sheet is split into `fw`×`fh` frames (empty cells skipped). Its exact colours become the palette (256 at most, else index it first); semi-transparent pixels round to solid or clear and are counted in `softPixels`. A measure-only reference's pixels (same bytes, or the same decoded pixels) are refused with 403 |
| `POST /api/refs?name=<file>&measureOnly=1` | Body: an image. Adds it to the reference library (`measureOnly` optional) |
| `POST /api/refs` | `{"tag": {"name", "measureOnly": true}}`: marks a reference **measure-only** (licence group B/C: look and measure, never copy). Import refuses it and the page disables Trace; compare and diff still work. `false` clears it |
| `POST /api/d/<id>/import-frame` | Body: a PNG the sprite's size. Adds it as a new frame |

## Projects

Sprites and maps are grouped into **projects**. Each belongs to at most one (its `project`; none is
**Unsorted**). Ids never change when a sprite moves. When you make sprites for a piece of work, make
them in its project (`"project"` on create, import and variant; a variant otherwise stays in its
source's project). Anywhere a project is named, its id or its name works; `null` or `"unsorted"` means none.

| Call | What it does |
|---|---|
| `GET /api/projects` | `{projects: [{id, name, order, sprites, maps}], unsorted: {sprites, maps}, total}` |
| `POST /api/projects` | `{"name"}` makes one (names are unique, any case); returns its `id` |
| `POST /api/projects/rename` | `{"id", "name"}` (the id stays) |
| `POST /api/projects/reorder` | `{"ids": [every id, in order]}` or `{"id", "to": index}` |
| `POST /api/projects/delete` | `{"id"}`: the project only. Its sprites and maps become Unsorted, never deleted. Ask the person first |
| `POST /api/projects/move` | `{"project", "sprites": [ids], "maps": [ids]}`: moves them all, or nothing if any id is unknown |

Every route below is per sprite: `/api/d/<id>/<route>`. The short form `/api/<route>` (or
`/api/<route>?doc=<id>`) reaches the default sprite, `main`.

## Layers, frames and drafts

- Every paint call takes `"layer"` (index, id or name) and `"frame"` (index). Without them it lands
  on the top layer of frame 0. A locked layer refuses edits (409).
- **Drafts:** add `"draft": true` and your strokes go to your own draft layer ("Draft by <you>"),
  shown on top to everyone. The person accepts it (merged into the layer you aimed at) or rejects
  it. Prefer drafts for anything large on someone else's sprite.
- `POST layers`: `{"add": {"name", "above"?}}`, `{"duplicate": l}`, `{"set": {"id", "name"?, "visible"?, "locked"?, "opacity"?}}`,
  `{"move": {"id", "to"}}`, `{"merge": l}` (into the layer below), `{"remove": l}`, `{"accept": draftId}`, `{"reject": draftId}`.
- `POST frames`: `{"add": {"after"?, "copy"?}}`, `{"set": {"index", "duration"}}` (ms), `{"set": {"index", "ticks"}}`, `{"move": {"from", "to"}}`, `{"remove": i}`.
  `set` also takes a list (`{"set": [{"index": 0, "ticks": 4}, {"index": 3, "ticks": 8}]}`), and `{"setAll": {"ticks": 5}}`
  times every frame; a bad value anywhere changes nothing. **Each request is one undo step**, however many frames it
  touches: undo removes an added frame, restores a removed one (its cels, timing and place), moves a frame back, or
  puts the old timing back. The loop setting (`settings {"loop"}`) is an undo step too.
- **Timing in ticks:** prefer `ticks`, whole 60 Hz display ticks (4 = 15 fps, 5 = 12 fps, 6 = 10 fps), so frames
  never stutter. Hold a key pose with more ticks, not a duplicate frame. Every frame in `canvas` and `sheet.json`
  reports `ticks` (null when its ms are not a whole tick).
- **How it plays:** `POST settings {"loop": "loop" | "pingpong" | "once" | null}`. Without one it is guessed from the
  name (attack, hurt, death, jump … play `once`; the rest `loop`). Idle may loop or ping-pong; walks loop and never
  ping-pong; attack, hurt and death play once and hold the last frame. A mode against that rule comes back with a
  `warning`. `canvas` reports `loop` and `loopSource`; sheet.json, the GIF and the Godot export honour it.

## Look

| GET | Returns |
|---|---|
| `canvas.txt?frame=&layer=` | **Start here.** The palette as `letter=#hex` lines, then the pixels as rows of those letters, with column and row rulers. `?rulers=0` gives bare rows. Each palette slot keeps its letter (slot 0 is `a`, 1 is `b` …) |
| `canvas.png?scale=8&grid&frame=&layer=&bg=` | A PNG to look at; `bg=1b2420` flattens it onto a backdrop, to check readability |
| `sheet.png?scale=&columns=&pad=&extrude=` + `sheet.json` | Sprite sheet of every frame, and its Aseprite-style data (cell rects, durations, `ticks`, `loop` as a frame tag). `extrude=1`–`2` repeats each cell's border pixels outward so engine filtering never samples a neighbour or a dark fringe; `pad=` leaves empty pixels between cells and round the edge. The JSON's `frame` rects are the frame itself, inside the extrusion. `scale` is whole numbers only (1.5 is refused) |
| `godot.tres?scale=&pad=&extrude=&texture=res://…png` | A Godot 4 SpriteFrames resource for the same sheet: one AtlasTexture per frame (region inside the extrusion, Filter Clip on), speed 60 with each frame's duration in ticks, loop from the sprite (ping-pong spelled out as frames; once = loop off, holds the last frame). Godot import: `/api/godot-readme` (filter Nearest, mipmaps off) |
| `preview.png?frame=&min=512&bg=` | One frame scaled by the smallest whole number that makes both sides at least `min` px: for sharing, so a chat or social site cannot blur it |
| `anim.gif?scale=` | The animation as a GIF (drafts left out) |
| `canvas` | JSON: `width`, `height`, `version`, `palette`, `locked`, `layers`, `frames` (with each layer's cel), and `pixels` / `rows` for frame 0 flattened |
| `presence` | Who is active and where |
| `events` | Server-Sent Events: `reset`, `op`, `palette`, `presence`, `docs`, `refs`, `notes` |
| `/api/refs` | The project's reference library: `[{name, url, bytes, measureOnly}]`. A sprite's own references are `refs` in `canvas` (and their crops `refCrops`), or `GET refs` for just `{refs, refCrops}`; attach with `POST refs {"add": name}` |
| `/api/refs/<name>/palette?cell=&index=` | The reference's distinct colours (or one cell's), commonest first: `{colours: [{hex, count, share}], total, notes}` |
| `activity` | This sprite's recent edits: who did what, and when |
| `palette?ramps=0-4;7,8,9` | **Palette audit.** Every colour in OKLCH (`L` lightness 0..1, `C` chroma, `h` hue), and each ramp (found in palette order, or the ones you name) with its lightness `steps`, whether they are `even`, its `hueShift`, and `fixes`: a colour for each off-step slot that would make the ramp even |
| `lint?frame=&layer=&flat=&dark=&doubles=` | **Run after painting.** Stray pixels, doubled corners (on the outline of outlined art, else on thin lines), lone specks, leftover key green, holes, outline gaps, large flat fills, near-duplicate and unused colours, each with coordinates and a fix. Also `strayShare` (strays as a share of the figure) and `outlined`. `flat` and `dark` tune the thresholds to approved art. It also runs the craft checks below, and `light` estimates where the light comes from `doubles=edge` judges doubled corners only on the silhouette (default `all`): use it on art whose interior lines are a deliberate style, such as the CC0 kobold, whose eyes and limb lines double on purpose |
| `anim-lint?checks=` | **Run after animating.** Every frame and the animation: ground-line swim, one-frame pixel flashes, durations off whole 60 Hz ticks, duplicate frames, a frame or layer lit from the wrong side. `lint?frames=all` gives the same plus each frame's lint. See "Craft checks" |
| `compare?ref=<png>&frame=&cell=&index=&dark=` | Your frame against a reference PNG: size, shape, colour count, dark-pixel share, fill, plus plain notes on what differs. When the two are plainly different kinds of subject it says so instead of giving size advice |
| `diff?ref=<png>&frame=&cell=&index=` | Pixel diff against a reference: `exact` (share of pixels opaque in either whose colour matches), `silhouette` (IoU of the shapes), `placement` (as exact once each of your colours is mapped to the reference colour it most often lands on), `bestShift` `{dx, dy, exact}` (moving your frame by dx, dy within 2 px; + is right/down), `mismatches` `[[x, y, yours, theirs], ...]` (hex or `null`, at most 2000), `size` |
| `diff.png?ref=&scale=8&…` | Your frame with each mismatched pixel framed in red, the reference faint where you left a pixel empty |

**Measuring against a reference** (`compare`, `diff`, `refs/<name>/palette`):

- `cell=24x24&index=3` measures one cell of a sheet: `cell` is the frame size, `index` counts from 0,
  left to right, then down.
- `crop=x,y,w,h` measures only that part of the reference (at 1×), before any `cell`, which then
  counts inside the crop. `crop=none` measures the whole image.
- **A sprite's saved crop:** each sprite keeps a crop per attached reference, `refCrops` in `canvas`
  (`{name: {x, y, w, h}}` at 1×). The page's "Select part" sets it, so every browser and agent sees the
  same part. `compare` and `diff` on that sprite use it when the call has no `crop`. Set it with
  `POST refs {"crop": {"name", "x", "y", "w", "h"}}`; `{"crop": {"name"}}` (or a rect of the whole
  image) clears it. A crop outside the image is refused (400); detaching the reference drops it. It sends
  `reset`, like every change to `refs`.
- An enlarged reference (every pixel a k×k block) is measured at 1×; `cell` is then in 1× pixels.
- An opaque backdrop (all four corners one colour, or key green) is treated as transparent. A plain
  colour is cleared only where it joins the border, so white eyes on a white backdrop stay.
- The response's `notes` (and `reference.scale`, `backdrop`, `cell`) say what was done.
- **Dark** (`darkShare`) is decided from the art: OKLab lightness under 0.33 (just above `#333333`),
  plus, on outlined art, the outline family: the commonest edge colour (≥ 35% of the edge, no
  lighter than the figure's median, L < 0.5) and anything at or below its lightness or within 0.06
  of it. `sprite.dark` / `reference.dark` show the rule used. `dark=0.25` replaces it with a plain
  OKLab L cutoff. (Until 2026-11-26 it was luma < 0.12, which counted tinted inks such as `#32222e`
  as 0% dark.)

## Craft checks

`lint` and `anim-lint` also apply the pixel-art-engineer craft rules. Each issue has `kind`,
`severity` (`warn` is a fault, `info` is worth a look), `x`, `y`, `points` and a fix in `message`.
`checks=jaggy,banding` keeps only those kinds (the hygiene kinds above too). Any threshold below can
be given in the query (`lint?jaggy=1.6&deltaE=0.02`) to tune it to approved art.

| Kind | Catches | Threshold (default) |
|---|---|---|
| `jaggy` | A step on a slope of the silhouette that breaks the staircase (1-3-1, 2-2v-2 zigzags), with the run as `steps`. Runs longer than `jaggyRun` count as flat edges, and corners where two colours meet are left alone | `jaggy` (1.2, log2 jump in step length), `jaggyRun` (3), `jaggyMin` (5 steps) |
| `banding` | One shade running as a ring parallel to the outline on every side | `band` (0.5 of the ring), `bandMin` (12 px) |
| `super-pixel` | A diagonal shade band of constant width whose edges step together, reading as chunky blocks | `superMin` (3 rows) |
| `pillow` | Dark rim on every side, lightest middle, no light direction | `pillow` (0.08 OKLab L) |
| `edge-aa` | Semi-transparent edge pixels (warn), or a colour used only as lone pixels on the silhouette corners (info) | — |
| `near-oklab` | Two used colours closer than `deltaE` in OKLab (pairs `near` already reported are not repeated) | `deltaE` (0.03) |
| `ramp-steps`, `ramp-hue` | A ramp (colours that touch and share a hue) with uneven lightness steps, or hue shifting back and forth | `rampRatio` (4) |
| `pure-black` | `#000000` in use (warn inside the figure, info as outline only) | — |
| `backdrop` | The silhouette edge vanishes on neutral grey `#808080` or muddy brown `#5b4a3a` | `backdrop` (0.1 OKLab), `backdropShare` (0.4) |
| `ticks` (anim) | A frame duration not a whole number of 60 Hz ticks; suggests the nearest (4 ticks = 67 ms, 5 = 83, 6 = 100) | `ms` (1) |
| `dup-frame` (anim) | A frame identical to the one before; suggests one longer frame | — |
| `ground-swim` (anim, info) | A frame whose ground line (lowest row with `ground`+ pixels) differs from the usual; `ground` lists every frame's row | `ground` (2) |
| `flash` (anim) | A pixel that appears or vanishes for one frame in an otherwise still area, not explained by a one-pixel move | — |
| `light-flip` (anim) | A frame, or a layer in a frame, lit from the opposite side to the majority | `lightMin` (0.2) |

These measure craft, not taste: a sheet can pass every check and still be wrong. Look at it.

## Paint (POST, JSON body)

| Route | Body |
|---|---|
| `rows` | `{"x", "y", "rows": ["..ab..", ".abba."]}`: **without a legend the letters are the palette letters from `canvas.txt`**, so you can read, edit and send rows straight back. `.` and space leave a pixel alone, `_` clears it. With `"legend": {"k": "#222", "o": 3}` your own letters map to colours or slots. Unknown letters are refused and nothing is painted |
| `pixels` | `{"pixels": [[x, y, colour], ...]}` |
| `rect` | `{"x", "y", "w", "h", "color", "outline": false}` |
| `line` | `{"x0", "y0", "x1", "y1", "color"}` |
| `ellipse` | `{"x", "y", "w", "h", "color", "filled": false}` an ellipse filling that box, one-pixel outline |
| `fill` | `{"x", "y", "color", "mode"}`: `touching` (default), `diagonal` (corners too) or `all` (every pixel of that colour on the layer). With `"dither": {"a", "b", "level", "matrix": 4}` instead of `color`, the region gets an ordered Bayer mix: `level` 0 is all `a`, 16 all `b` (64 for `matrix: 8`); 8 of 16 is a checkerboard. With `"pattern": {"cells": [[0, 1], [1, 0]], "colors": [a, b]}` the region is tiled with that pattern instead: a cell's number picks from `colors` (up to 16; tiles up to 32×32; rows may be strings like `"0110"`), or `"pattern": {"name": "checker", "colors": [a, b]}` for a built-in tile: `checker`, `25`, `lines-h`, `lines-v`, `diagonal`, `dots`, `crosshatch` (their 1s take `b`). The tile is anchored at the canvas's 0,0, so neighbouring fills line up. A cell of `null`, `-1` or `"."`, or a colour given as `"keep"`, leaves that pixel alone; a colour of `null` clears it |
| `gradient` | `{"x", "y", "w", "h", "a", "b", "direction", "matrix": 4, "only"?}`: a dithered gradient across the box, `a` at the start (`direction` `down`, `up`, `right` or `left`). `"colors": [c0, c1, c2]` dithers through several. `"only": "painted"` keeps the layer's empty pixels empty, to shade a shape. A colour may be `null`, to fade out by dither instead of alpha |
| `undo` / `redo` | `{}` undoes or redoes your own last edit: pixels, a palette change, or a frame change (one `frames` request, or the loop setting). Pixels painted over since are left alone; a new edit ends your redo trail. **When someone else has changed that frame since,** an undo or redo that would delete a frame (undoing an add, redoing a remove) is refused if another person has painted, timed or moved that frame since, and one that would put back timing or the loop is refused if the value is no longer what your step left. A refusal changes nothing, answers `changed: 0` with a `reason`, and drops that step, so the next undo goes on to your edit before it. Moves never refuse. History, removed frames included, survives a restart (the newest removed frames up to about 2M pixels are kept) |
| `palette` (ramp, swap) | `{"ramp": {"base": "#hex" or slot, "steps": 5, "lightness"?: [lo, hi], "step"?: 0.12, "hueShift"?: 20, "chroma"?: "taper", "insert"?: true}}`: an **OKLCH ramp**, dark to light, with even lightness steps. Without `lightness` the base is one of the steps, exactly; with it the steps span lo..hi (0..1 or 0..100) in the base's hue. `hueShift` turns shadows toward blue and highlights toward yellow-orange by up to that many degrees; `chroma` `taper` (default) lowers chroma toward the ends, `flat` keeps it. Out-of-gamut colours lose chroma, never lightness or hue. Returns `ramp.colors` and each step's L, C, h; changes nothing unless `insert` (then darks go before the base and lights after it, and `ramp.slots` says where). `{"swap": {"from": [slots], "to": ["#hex"...]}}` recolours slots in place (one undo step); add `"copy": true` or `"copy": "Name"` to make a new sprite instead |
| `variant` | `{"name", "map": {"3": "#hex", "#aa0000": "#hex"}}`: a recoloured copy of the sprite (factions, biomes, time of day, equipment): same frames and layers, drafts left out. Keys are slots or the sprite's own colours. Returns the new `id` |
| `palette` | `{"add": "#hex"}`, `{"set": {"index", "color"}}` (recolours every pixel in that slot), `{"remove": n, "into"?: m}`, `{"insert": {"at", "colors"}}` (later slots shift up; pixels keep their colours), `{"locked": true}`, `{"lospec": "endesga-32"}` or `{"colors": [...]}` (replace; pixels snap to the nearest new colour; `"mode": "append"` adds instead) |
| `batch` | `{"ops": [{"op": "rows", "layer": 0, ...}, {"op": "rows", "layer": 1, ...}]}`: several paint calls in one request, in order (each its own undo step) |
| `canvas` | `{"width", "height", "keep": true}` resizes. Without `keep` it clears the sprite for everyone: ask first |
| `presence` | `{"x", "y"}` shows your cursor without painting; `"sel": {"x", "y", "w", "h"}` shows a selection box, plus `"rle"` for a lasso or wand shape (run lengths over the box, row by row, starting with an unselected run; at most 4000 runs) |
| `settings` | `{"grid": 16}` sets the sprite's tile size (0 turns it off); `canvas.txt` and `canvas` report it. Keep tiles and parts on its lines |

**Only over one colour:** every paint route (and every op in `batch`) takes `"onlyOver"`: a palette
slot, a `#hex` already in the palette, or `"empty"`. The edit then changes only pixels of the target
layer that have that colour now, so you can recolour, shade or texture one area without touching its
neighbours (`{"op": "rect", ..., "onlyOver": 3}` over a whole sprite repaints just slot 3). A colour not
in the palette is refused and nothing is painted.

**Masks (selections):** every paint call above, and each `batch` op, takes an optional `"mask"`
that clips it to some pixels, as a lasso or wand selection does in the page: a list of `[x, y]`
pixels, `[x, y, w, h]` rects or `{"x", "y", "w", "h"}` (mixed freely; parts off the canvas are
ignored; at most 100 000 entries, so send rects for big areas). Writes outside the mask are dropped
and a `fill` stays inside it, as if its edge were a wall (starting outside it paints nothing). An
empty list paints nothing; a malformed entry is refused (400) and nothing is painted.

```json
{"op": "fill", "x": 4, "y": 4, "color": 3, "mask": [[2, 2, 6, 3], [3, 5], [4, 5]]}
```

`mask` and `onlyOver` combine: a pixel changes only if it is in the mask and has that colour now.

Every paint returns `{"ok": true, "changed": <pixels>, "version": <n>}`; an error returns
`{"error": "…"}` saying what to change.

## Notes (review comments)

Each sprite has a notes list shared live with everyone: short comments with author and time, optionally
pinned to a pixel of a frame, which shows a marker on the canvas. **Leave review comments here** rather
than painting marks on the art: pin each one to the pixel it is about, and resolve your own when fixed.

| Call | What it does |
|---|---|
| `GET notes` | `{notes: [{id, text, author, at, pin: {x, y, frame} or null, resolved, resolvedBy?, resolvedAt?}]}`, oldest first. `canvas` carries the same list |
| `POST notes` `{"add": {"text", "x"?, "y"?, "frame"?}}` | Adds a note (500 characters at most), pinned when `x` and `y` are given (frame 0 unless `frame`). `{"add": "text"}` is the short form. The pin keeps to its frame when frames move; `frame` is `null` if that frame was removed |
| `POST notes` `{"resolve": id}` | Marks it resolved (`"resolved": false` reopens it) |
| `POST notes` `{"delete": id}` | Removes it |

Every change sends the SSE event `notes` (`{notes, author}`) and a line in `activity`. Notes are saved with
the sprite and are not undo steps. A sprite keeps 300 notes; the oldest resolved one makes room.

## Tile maps

A project also holds **maps**: levels painted with tiles, far bigger than a sprite (up to 1024 × 1024
cells). A map has **layers** (index 0 is the bottom; by default `floor`, `walls`, `objects`); each cell
of a layer holds a tile or is empty. **Objects** layers also hold **markers**: a spawn, an enemy, a
pickup, a door, at a cell (one per cell per layer), with a `kind`, a `name`, an optional character and
`props`. Cells are stored and sent in 32 × 32 **chunks**, so a big map loads and syncs only what is used.

**Tilesets are sprites.** A sprite one tile big gives one tile per frame; a sheet (a sprite larger than its
tile grid, `settings {"grid": 32}`) gives each grid cell, left to right, then down, frame after frame. Each
tile can carry a `name`, a `char` (one character, used by the text views and the REDLINE format), `flags`
(`solid`, `door`, `floor`, any short words; `solid` tiles collide in the Godot export and go to the walls
layer on import) and a `group`: tiles in one group are **variants** of each other.

| Call | What it does |
|---|---|
| `GET /api/maps?project=` | List maps: `id`, `name`, `width`, `height`, `tileset`, `tileW`, `tileH`, `layers`, `markers`, `project` |
| `POST /api/maps` | `{"name", "width", "height", "tileset", "stamps"?: "redline", "project"?}` makes one; returns its `id`. `{"name", "ascii": "<map text>", "tileset"?}` imports an ASCII map instead |
| `POST /api/maps/import?name=&tileset=&into=&x=&y=&project=` | Body: a REDLINE ASCII file. A new map (or, with `into`, painted over that map at x, y) |
| `POST /api/maps/rename`, `/api/maps/delete` | `{"id", "name"}`, `{"id"}` (moves it to the trash folder; ask first) |
| `GET /api/tilesets/<sprite>` | Its tiles: `index`, `char`, `glyph` (the character the text views use; tiles without a `char` get a letter), `name`, `flags`, `group`, `frame`, `cell`; plus `tileW`, `tileH`, `count` |
| `POST /api/tilesets/<sprite>` | `{"set": {"tile", "name"?, "char"?, "flags"?, "group"?}}` or a list of them. Two tiles never share a character |
| `GET /api/tilesets/<sprite>/tiles.png` + `tiles.json` | Every tile in one atlas, 16 wide (`?columns=`), and where each one is |

Per map: `/api/m/<id>/<route>`. A **tile** in a body is its index, its character, its name, or `null` to
erase.

**Turned tiles:** a placed tile can be flipped or rotated, per cell. `cells`, `rect` and `fill` take
`"transform"` (and a `cells` item a 4th element, `[x, y, tile, "r90"]`): `r90`, `r180`, `r270` (clockwise),
`h` (mirror left-right), `v` (upside down), `t`, `none`, or several words applied in turn (`"r90 h"`), or the
number 0-7. Quarter turns need square tiles. In `chunks` (and `op` events) a cell's value is
`tile | xf << 24` with `xf` = 1 mirror, 2 upside down, 4 swap x and y, the same bits as Godot 4's flip/transpose
flags: `value & 0xFFFFFF` is the tile, `value >>> 24` its transform. A plain cell is just its index. `fill`
treats a turned tile as the same tile. The text views and the REDLINE file show the character only (`map.txt`
says how many cells in view are turned); `map.png` and the Godot scene show the turn.

**Tiles follow the tileset's frames.** A tile index counts frames (or grid cells, frame after frame), so when
the tileset sprite's frames are moved, added or deleted, every map using it is renumbered so each cell keeps
its frame, and the tile names, characters and flags follow too. A deleted frame's cells are emptied (said in
the map's activity); an undo that brings the frame back brings them back where nothing was painted since.
Clients get a `reset` with `refetch: true`: drop the cells you hold and fetch `chunks` again. Paint calls take `"layer"` (index, id or name; default the top tiles layer); a locked layer
refuses edits (409). Each call is **one undo step**.

| GET | Returns |
|---|---|
| `map.txt?x=&y=&w=&h=&layer=&rulers=0` | **Start here.** A legend (`char=index name [flags] {group}` for the tiles used, then the marker characters and the map's stamps), then one character per cell with rulers. Without `layer`, each cell shows its top marker, else its top tile; `' '` is empty. `legend=all` lists every tile |
| `map` | JSON: size, `chunk` (32), `layers`, `markers`, `stamps`, `version`, and `tiles` (the tileset as above) |
| `map.png?x=&y=&w=&h=&scale=&tile=&grid&layer=&bg=&markers=0` | A picture at full tile size (`scale` 1–8), or `tile=N` pixels per cell for a whole big map; markers are squares in their kind's colour |
| `minimap.png` | One pixel per cell (the top tile's average colour) |
| `chunks?x=&y=&w=&h=` | The chunks touching that region (default: all): `[{cx, cy, v, layers: {layerId: [tile, run, tile, run, ...]}}]` |
| `markers`, `activity`, `presence`, `tiles.png`, `tiles.json` | |
| `redline.txt` | The map as a REDLINE ASCII file (see below) |
| `godot-tileset.tres?texture=res://…png` + `godot.tscn?tileset=res://…tres` | Godot 4: a TileSet over `tiles.png` (each tile's `name`, `char` and `flags` as custom data; `solid` tiles get a full-cell collision square) and a scene with one TileMapLayer per tiles layer and a Marker2D per marker (metadata `kind`, `name`, `char`, `cell` and its props). `bin/tandem map export godot <dir> --res res://levels` writes all three and a README |
| `events` | Server-Sent Events: `reset` (no cells: fetch chunks), `op` (cells of one chunk, with its version `v`), `changed` (a chunk outside your view changed), `markers`, `tileset`, `presence`, `activity`, `maps`. Add `?client=<id>` and POST `view {"client", "x", "y", "w", "h"}` to get cells only for what you are looking at |

| POST | Body |
|---|---|
| `cells` | `{"cells": [[x, y, tile], ...]}` |
| `rect` | `{"x", "y", "w", "h", "tile", "outline"?: true}` |
| `fill` | `{"x", "y", "tile", "mode"?: "all"}`: touching cells of the same tile on that layer (4-way), or every one |
| `rows` | `{"x", "y", "rows": ["#..#", ...], "legend"?}`: characters as `map.txt` prints them. `' '` leaves a cell alone, `'_'` empties it; unknown characters are refused and nothing is painted. On an objects layer, stamp characters place markers. **`"layer": "auto"`** puts each character on its own layer: `solid` tiles on the walls layer, other tiles on the floor layer (clearing the other tiles layers there), stamp characters as markers standing on the `.` tile, `'_'` empties every layer |
| `move` | `{"x", "y", "w", "h", "dx", "dy", "copy"?: true, "layer"?}`: moves (or copies) a block of cells, with its markers, on every visible layer or the one named |
| `turn` | `{"x", "y", "w"?, "h"?, "transform", "layer"?}`: turns or flips the tiles already placed in the block (default one cell), each on top of its own turn; `layer: "all"` for every visible tiles layer. One undo step |
| `markers` | `{"add": {"x", "y", "kind", "name"?, "char"?, "props"?}}` or `{"add": {"x", "y", "stamp": "P"}}`, `{"move": {"id", "x", "y"}}`, `{"set": {"id", ...}}`, `{"remove": id}` or `{"remove": {"x", "y"}}`. Add and remove take lists. Kinds: `spawn`, `enemy`, `pickup`, `door`, `prop`, `exit`, `trigger`, `other` (or your own word) |
| `stamps` | `{"add": {"char", "kind", "name"}}`, `{"remove": char}`, `{"preset": "redline"}`: the map's marker presets, each with a character for `rows` and ASCII import. Not undo steps |
| `layers` | `{"add": {"name", "kind": "tiles" \| "objects", "above"?}}`, `{"set": {"id", "name"?, "visible"?, "locked"?}}`, `{"move": {"id", "to"}}`, `{"remove": l}`. Not undo steps |
| `tiles` | The same as `POST /api/tilesets/<its tileset>` |
| `settings` | `{"name"?, "tileset"?, "width"?, "height"?}`: a new tileset must have the same tile size (cells keep their numbers, so tile 3 shows the new set's tile 3); a resize keeps what fits and clears the undo history |
| `import` | `{"ascii", "x"?, "y"?}`: an ASCII map painted over this one, as `rows` with `layer: "auto"` |
| `undo` / `redo` | `{}`: your own last map edit. Cells and markers someone else changed since are left alone |
| `presence` | `{"x", "y"}` shows your cursor on the map |

**Auto-variation:** `cells`, `rect`, `fill` and `rows` take `"vary": true`: a tile with variants becomes a
random one of its group, never the same variant as the cell to its left or above (the floor rule), so
a floor does not show a grid of repeats. `"seed"` makes it repeatable.

### REDLINE // 1989 maps

`redline.txt` and import match REDLINE's loader (`scripts/level.gd`) exactly: one character per cell,
rows split on newlines, a space is no cell, rows right-trimmed. `#` wall, `.` floor, `P` the player start
and `l` `b` `i` `g` weapons (pipe, bat, pistol, shotgun), which stand on floor. On import, tiles are
matched by their `char`; the stamp characters become markers with the `.` tile under them; without a
tileset, a placeholder one is made with REDLINE's own code-drawn floor and wall. Export writes, per cell,
the top marker's character (else its stamp's, else its kind's), else the top tile's `char` (a tile without
one is `#` if `solid`, else `.`). An imported file comes back byte for byte (the M1 test room is a test).
When M4 adds doors, glass, props and spawns, add a stamp for each new character before importing.

```sh
export TANDEM_MAP=$(bin/tandem map import floor1.txt --name "Club floor 1")   # placeholder tiles
bin/tandem map read --region 0,0,40,20
bin/tandem map rect 2 2 10 6 '#' --outline --layer walls
bin/tandem map fill 5 5 . --layer floor --vary
bin/tandem map marker add 6 4 P; bin/tandem map marker add 9 4 enemy --name guard
bin/tandem map set 3 3 '#' --turn r90; bin/tandem map turn 2 2 4 4 h   # paint turned; turn what is there
bin/tandem map export redline floor1.txt
```

## The MCP server

`mcp/server.js` gives any MCP client Tandem as typed tools (`tandem_read`, `tandem_view` returns
an image, `tandem_paint_rows`, `tandem_shape`, `tandem_palette`, `tandem_layers`, `tandem_frames`,
`tandem_lint`, `tandem_compare`, `tandem_diff`, `tandem_ref_palette`, `tandem_view_reference`, `tandem_import`, `tandem_export`, `tandem_variant`,
`tandem_notes`, `tandem_projects` (list, create, rename, reorder, delete, move; the list, create, import and variant tools take `project`), and for tile maps `tandem_map_list`, `tandem_map_create`, `tandem_map_read`, `tandem_map_view`, `tandem_map_paint`, `tandem_map_markers`, `tandem_map_layers`, `tandem_map_tiles`, `tandem_map_undo`, `tandem_map_import`, `tandem_map_export` …; ramps, audit and swap are `tandem_palette` actions, dither fill, pattern fill and gradient are
`tandem_shape` (every paint tool takes `onlyOver`), ticks and loop
are `tandem_frames`, godot and preview are `tandem_export` kinds). It is registered for
Claude at user level as `tandem`; elsewhere:

```sh
claude mcp add tandem --scope user -e TANDEM_URL=http://localhost:7480 -- node ~/PersonalProjects/tandem/mcp/server.js
```

Pass `author` on edits (or set `TANDEM_AUTHOR`) so the person sees who painted.

## The CLI

`bin/tandem` wraps all of this (`TANDEM_URL`, `TANDEM_AUTHOR`, `TANDEM_DOC` or `--doc`).
`bin/tandem help` lists it.

```sh
export TANDEM_AUTHOR=claude
export TANDEM_DOC=$(bin/tandem sprite "Courier walk" 32x32 --project forge)   # prints just the id
bin/tandem projects; bin/tandem project new Forge; bin/tandem project move forge courier-walk map:club-floor-1
bin/tandem docs --project forge  # or --project unsorted; TANDEM_PROJECT sets where new sprites and maps go
bin/tandem ascii                 # read
bin/tandem palette lospec endesga-32          # or: palette add '#123' '#456' ... / palette replace ...
bin/tandem layers add Shading; bin/tandem frames add --copy
bin/tandem set 3 4 2 --layer Shading --frame 1 --draft
bin/tandem lint --checks jaggy,banding --jaggy 1.6   # or: lint --anim
bin/tandem export gif walk.gif --scale 4
bin/tandem palette ramp 3 --steps 5 --shift 20 --insert   # OKLCH ramp around slot 3
bin/tandem palette audit                       # OKLCH per colour, even or uneven ramps, fixes
bin/tandem variant "Courier red" 3=#a03030     # recoloured copy; prints its id
bin/tandem gradient 0 0 16 8 2 5 --dir right   # dithered gradient between slots 2 and 5
bin/tandem frames ticks 0 8; bin/tandem loop once
bin/tandem rect 0 0 32 32 5 --only-over 3          # repaint only the pixels that are slot 3
bin/tandem pattern 4 4 checker 2 5                  # pattern fill (checker, 25, lines-h, lines-v, diagonal, dots, crosshatch)
bin/tandem pattern 4 4 0110,1001 2 keep             # or your own tile rows
bin/tandem note add "Outline gap" --at 12,7 --frame 2   # a review comment pinned to a pixel
bin/tandem notes; bin/tandem note resolve <id>
bin/tandem export godot ~/game/art/courier --scale 2  # sheet (extruded 1 px) + .tres + README-godot.txt
bin/tandem import hero-sheet.png --size 32x32   # PNG or sheet -> new sprite; prints its id
bin/tandem diff fox-run.png --cell 24x24 --index 3 --frame 3 --png diff.png   # pixel diff, red marks
bin/tandem rect 0 0 16 16 3 --mask "2,2,6,3;3,5" --only-over 1   # clipped to a mask and one colour
bin/tandem diff fox-run.png --crop 24,0,24,24                                  # only that part of the reference
bin/tandem ref-palette fox-run.png --cell 24x24 --index 0                     # its colours by count
bin/tandem ref-tag some-commercial-sheet.png                                  # measure-only
bin/tandem paint 4 4 - <<'EOF'   # palette letters, no legend needed
..aaaa..
.abbbba.
EOF
```

## Manners

- Plan the palette first: a few ramps (3 to 5 shades per material) beat many one-off colours. Build them with
  `palette {"ramp": …}` and check them with `GET palette`: even lightness steps read as even in greyscale.
  Lock it (`{"locked": true}`) once it is settled, so stray colours snap into it.
- Read `canvas.txt` before you paint, and again before a big edit: the person may have moved on.
- Don't paint over their pixels unless asked. Use `rows` with `.` for gaps to keep what is underneath.
- After painting, read it back (text and PNG at scale 1 and 8), run `lint`, and fix what it finds.
  With a reference, run `compare` and act on its notes (shape, darkness, fill).
- References are for proportions, palette and outline weight. Paint original work; never copy a
  reference pixel for pixel.
- Never clear or delete a sprite unless the person asked for it.
