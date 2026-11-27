# Tandem roadmap

From the pixel-art books (Silber, Azzi, Dawe & Humphries, Les Forges, Haynes, Davies, "Pixel
Secrets"), a review of Aseprite, Pixelorama, Pyxel Edit, Pro Motion and Lospec, research on agent
pixel-art tooling, and the 2026-11-26 sprite test against a studio's top-down sprites.

`[x]` done · `[ ]` to do. Phases are committed one at a time.

## Phase 1: foundations (done)
- [x] Projects hold many named sprites; per-sprite API routes and live streams; switcher in the page
- [x] Palette mode: pixels store a slot; editing a slot recolours everywhere; add, remove, lock
- [x] Lospec palette import (replace, or append)
- [x] Text view with fixed palette letters and row/column rulers; `rows` round-trips without a legend
- [x] References: several images, show beside, trace on top, movable (Move mode, Option-drag, Option-arrows)
- [x] Keyboard drawing on the canvas; arrow-key toolbar; live regions; skip link (web-design-guidelines review)
- [x] Deleted sprites go to a trash folder; destructive buttons ask twice
- [x] Localhost-only by default
- [x] API tests (`npm test`)

## Phase 2: layers and frames (done)
- [x] Layers: show/hide, lock, opacity, reorder, duplicate, merge; agents address a layer
- [x] Frames and a timeline: add (copy), delete, timing, playback
- [x] Onion skin
- [x] Sprite sheet + JSON export; animated GIF; frame PNG
- [x] Agent drafts: paint into a proposal layer the person accepts or rejects
- [x] Redo (per author)

## Phase 3: drawing tools (mostly done)
- [x] Pixel-perfect pencil (no doubled corners)
- [x] Rectangle selection with move, copy, cut, paste (across sprites), flip, rotate 90°, delete; one undo step per move
- [x] Lasso and magic-wand selection; selections are masks (Shift adds, Alt takes away) that every selection op and every paint tool honours; agents clip paint with `mask`
- [x] Mirror drawing (horizontal, vertical, both)
- [x] Line snapping to clean slopes (1:1, 2:1, 1:2, straight); Shift squares boxes and ellipses
- [x] Ellipse, filled box and ellipse; fill options (touching, diagonal, every pixel of a colour)
- [x] Dither brush; shading tool that steps along the palette; pattern fill (built-in tiles or the selection)
- [x] Brush sizes (1–8 px, square or round); colour-mask painting (only over one colour), `onlyOver` for agents
- [x] Notes: short shared comments per sprite, pinnable to a pixel (markers on the canvas); CLI `notes`, MCP `tandem_notes`
- [x] Ramp maker with hue shift; OKLCH ramps with even lightness and a greyscale check; palette swap and recoloured variants
- [x] Ordered (Bayer 2/4/8) dither fill and dithered gradients; the dither brush has 12/25/50/75% patterns
- [x] Frame timing in 60 Hz ticks; loop / pingpong / once per sprite, in sheet.json, the GIF and Godot
- [x] Engine export: extruded and padded sheets, whole-number scale only, Godot 4 SpriteFrames, ≥ 512 px share preview

## Phase 4: seeing the work (done)
- [x] 1x and 2x preview, live while drawing and playing, light or dark backdrop
- [x] Tile-repeat preview (3×3) and half-tile offset, wrapping like a game map
- [x] Tile grid saved per sprite (agents see it), with snapping for selections and moves
- [x] Reference size: actual, fit the sprite, half, double, 4×; crop a reference to the part to use (Show, Trace, Onion, Diff, Compare)

## Phase 5: agents (done)
- [x] Lint: stray pixels, doubled corners, lone specks, near-duplicate and unused colours (banding still to do; uneven ramp steps: `GET palette` audit)
- [x] Compare against a reference PNG: size, shape, colours, dark share, fill, with notes
- [x] MCP server wrapping the API (17 tools, registered for Claude at user level)
- [x] Bench: four original briefs (character, walk cycle, seamless tile, prop) and a mechanical grader (bench/)

## Phase 6: together and platform
- [x] Clash marking: painting over pixels someone else changed in the last 10 s is reported to both (cross-author undo still to do)
- [x] Others' selections shown live; follow mode (click a person; Escape stops) (notes panel still to do)
- [x] Undo and redo history survives a restart (side file per sprite); every sprite saved on shutdown
- [x] Access token for LAN sharing (this machine always allowed); launchd service scripts
- [x] Projects that group sprites and maps (data/projects.json, a `project` field per file, absent = Unsorted): switcher, manage and move dialogs in the page, `/api/projects`, `tandem projects` / `tandem project`, `tandem_projects`; deleting a project never deletes a sprite
- [x] Large maps in chunks and tile maps (touch support dropped: not needed)
- [x] Reference crop saved on the sprite (`refCrops`, live to every browser and agent; compare and diff use it), not per browser
- [x] Tile maps: flip and rotate a placed tile per cell (Z, Shift+Z, X, Y; `turn`, `transform`), in the PNG and the Godot scene; REDLINE text unchanged
- [x] Tile maps: switch a map's tileset from the page; rename a layer inline (F2 or double-click), not a prompt
- [x] Tile maps follow the tileset's frames by id when frames move, are added or deleted (an undone delete brings the cells back)
- [x] Mirror drawing keys: X left-right, Y top-bottom (both: four ways), shown in the tooltips
- [x] Tool options wrap onto a second row when the stage is narrow (1000 px), instead of scrolling out of sight
- [x] Preview panel rings the pinned notes on the frame ("Pinned notes" toggle)

## From the 2026-11-26 study agents (reference and compare)
- [x] `compare?cell=WxH&index=` so a frame is measured against its cell of a reference sheet, not the whole sheet
- [x] Pixel diff mode: exact-colour, silhouette and placement scores plus a best-shift hint (tandem-study/bin/score.py, built in): `diff`, `diff.png`, `tandem diff`, `tandem_diff`
- [x] Mismatch overlay in the browser, on the `diff` contract
- [x] Treat an opaque white or key-green backdrop on a reference as transparent, or warn; detect an enlarged reference (every pixel a k×k block) and measure it at 1×
- [x] Numbered pixel-grid rulers in the reference trace overlay (the biggest single help in the fox copy: 23% to 100%)
- [x] darkShare threshold: luminance 0.12 misses near-black ink such as #32222e (0.157), so a sprite drawn in it reports 0% dark
- [x] Re-measure the skill's darkShare targets with the new rule (black-outlined characters in ordinary colours are unchanged; dark-clothed ones rise 7–33 points; tinted-ink art goes from 0% to 20–33%)
- [x] Dark threshold from the art itself (the colours on the silhouette's edge) or `dark=` on compare as on lint: tinted outlines (#2c1d35 at 0.133) go uncounted, so compare called a 50–62% dark reference "12% dark"
- [x] Compare notes should not assume like for like (a hands-and-bat overlay against a whole body gave "keep within 5% of its height")
- [x] Tag a reference measure-only (licence group B/C), so import refuses it (bytes or decoded pixels); `measureOnly` in `/api/refs`
- [x] Page: disable Trace and paste-from-reference for a measure-only reference, and a toggle to set the tag
- [x] Enlarged per-frame reference view, and the reference side by side or onion-skinned in the editor
